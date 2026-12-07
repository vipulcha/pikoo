import { Server, Socket } from "socket.io";
import {
  SOCKET_EVENTS,
  RoomSettings,
  RoomState,
  TimerState,
} from "./types.js";
import {
  getRoom,
  createRoom,
  saveRoom,
  startTimer,
  pauseTimer,
  resetTimer,
  skipPhase,
  addTime,
  MAX_ADD_TIME_SEC,
  addParticipant,
  removeParticipant,
  updateParticipantName,
  updateSettings,
  addMessage,
  ensureUserTodos,
  addTodo,
  updateTodo,
  deleteTodo,
  setActiveTodo,
  setTodoVisibility,
  reorderTodos,
  addActivity,
  pushActivity,
  setSchedule,
} from "./store.js";
import { ChatMessage, Participant, UserTodos, getInitialTimerState } from "./types.js";
import { track, logJoin, logVisitor, formatStay, markCrawler } from "./stats.js";
import { setupLibraryHandlers } from "./library.js";
import { log } from "./logger.js";
import { withRoomLock } from "./room-lock.js";
import { roomForUser, todosForUser } from "./views.js";
import { socketEventLimiter, chatMessageLimiter } from "./rate-limit.js";
import { DEV_ROOM_ID, DEV_NAME, DEV_AWAY_MS, hashSecret, isDevHostSecret, isReservedDevName, ensureDevRoom } from "./devRoom.js";
import {
  sanitizeName,
  sanitizeMessage,
  sanitizeTodoText,
  sanitizeRoomId,
  sanitizeUniqueId,
  sanitizeSchedule,
  isValidTodoId,
  isValidBoolean,
  sanitizeSettings,
  sanitizeUserSecret,
} from "./sanitize.js";

interface JoinRoomPayload {
  roomId: string;
  name: string;
  uniqueId: string;
  secret?: string;
}

interface SendMessagePayload {
  text: string;
}

interface TodoAddPayload {
  text: string;
}

interface TodoUpdatePayload {
  todoId: string;
  text?: string;
  completed?: boolean;
}

interface TodoDeletePayload {
  todoId: string;
}

interface TodoSetActivePayload {
  todoId: string | null;
}

interface TodoSetVisibilityPayload {
  isPublic: boolean;
}

interface TodoReorderPayload {
  todoIds: string[];
}

interface UpdateNamePayload {
  name: string;
}

// Rate-limit guard — returns true if blocked
function rateLimited(socket: Socket, label?: string): boolean {
  if (!socketEventLimiter.consume(socket.id)) {
    socket.emit(SOCKET_EVENTS.ERROR, { message: "Too many requests, slow down" });
    return true;
  }
  return false;
}

// In host mode only the creator controls the timer, but only while they're in the room
// (otherwise the room would be stuck if they leave or are away). Rooms without a recorded host stay open.
function canControl(room: RoomState, uniqueId: string): boolean {
  // The work-with-dev room is the developer's session: only they ever control it
  if (room.id === DEV_ROOM_ID) return !!room.hostId && room.hostId === uniqueId;
  if (room.settings.mode !== "host" || !room.hostId) return true;
  if (room.hostId === uniqueId) return true;
  return !room.participants.some(p => p.uniqueId === room.hostId && !p.away);
}

// ============================================
// Per-viewer broadcasts (private todos and secrets stay on the server)
// ============================================

async function emitRoomState(io: Server, roomId: string, room: RoomState | null | undefined): Promise<void> {
  if (!room) return;
  const sockets = await io.in(roomId).fetchSockets();
  for (const s of sockets) {
    s.emit(SOCKET_EVENTS.ROOM_STATE, roomForUser(room, s.data.uniqueId));
  }
}

async function emitTodos(io: Server, roomId: string, userTodos: RoomState["userTodos"]): Promise<void> {
  const sockets = await io.in(roomId).fetchSockets();
  for (const s of sockets) {
    s.emit(SOCKET_EVENTS.TODOS_UPDATE, { userTodos: todosForUser(userTodos, s.data.uniqueId) });
  }
}

// ============================================
// Leaving a room, and being away
// ============================================
// A person leaves when their last connection to the room goes, not when one of
// several tabs (or a phone next to a laptop) closes. How it went decides the rest:
// - The page closed the connection (tab closed, left the room page): the leave is
//   announced CLOSED_GRACE_MS later, just long enough for a reload to come back quietly.
// - The connection dropped (tab in the background, phone app switch, laptop asleep,
//   Wi-Fi): they stay listed as away for up to AWAY_MS. If they're back in that time
//   the room sees nothing; otherwise the leave is announced, dated when they went.

const CLOSED_GRACE_MS = 15_000;
const AWAY_MS = 30 * 60_000;
/** Work-with-dev room: how long the developer's dropped connection gets before the session-end countdown */
const DEV_DROP_GRACE_MS = 60_000;
/** Connections listed in Redis that this server never had dropped around when it started (a deploy or restart) */
const BOOT_AT = Date.now();

type LeaveHow = "closed" | "dropped";

interface PendingLeave {
  roomId: string;
  uniqueId: string;
  name: string;
  /** When their visit started (0 if unknown) */
  joinedAt: number;
  /** When their last connection went */
  leftAt: number;
  how: LeaveHow;
  /** What the timer was doing when they went, for the leave line */
  moment: string;
  /** Their entries still listed in room.participants */
  socketIds: Set<string>;
  timer: NodeJS.Timeout;
}

// One per person and room
const pendingLeaves = new Map<string, PendingLeave>();
const leaveKey = (roomId: string, uniqueId: string) => `${roomId}\n${uniqueId}`;

// A deploy or restart is under way: leave the room lists as they are, the next server picks them up
let shuttingDown = false;
export function stopLeaves(): void {
  shuttingDown = true;
  for (const p of pendingLeaves.values()) clearTimeout(p.timer);
}

/** The same person coming back to the same room: stop their pending leave and return it */
function takePendingLeave(roomId: string, uniqueId: string): PendingLeave | undefined {
  const key = leaveKey(roomId, uniqueId);
  const p = pendingLeaves.get(key);
  if (!p) return undefined;
  clearTimeout(p.timer);
  pendingLeaves.delete(key);
  return p;
}

/** How many of this person's connections are in the room right now (other tabs, other devices) */
async function liveConnections(io: Server, roomId: string, uniqueId: string, exceptSocketId?: string): Promise<number> {
  const sockets = await io.in(roomId).fetchSockets();
  return sockets.filter((s) => s.data.uniqueId === uniqueId && s.id !== exceptSocketId).length;
}

// Must be called while holding the room lock
// Their last connection went: announce the leave later, unless they come back first
async function beginLeave(
  io: Server,
  leave: Omit<PendingLeave, "timer" | "socketIds"> & { socketIds: string[] },
): Promise<void> {
  const key = leaveKey(leave.roomId, leave.uniqueId);
  const existing = pendingLeaves.get(key);
  if (existing) clearTimeout(existing.timer);
  // Two tabs that dropped together: one leave, from the earlier start to the later end
  const newer = !existing || leave.leftAt >= existing.leftAt;
  const p: PendingLeave = {
    ...(newer ? leave : existing),
    joinedAt: existing && existing.joinedAt && (!leave.joinedAt || existing.joinedAt < leave.joinedAt) ? existing.joinedAt : leave.joinedAt,
    socketIds: new Set([...(existing?.socketIds ?? []), ...leave.socketIds]),
    timer: undefined as unknown as NodeJS.Timeout,
  };
  const wait = p.how === "closed" ? CLOSED_GRACE_MS : AWAY_MS;
  p.timer = setTimeout(() => {
    withRoomLock(p.roomId, () => finishPendingLeave(io, p)).catch((err) => {
      log.socket.error("Delayed leave error", { error: String(err), roomId: p.roomId });
    });
  }, Math.max(0, p.leftAt + wait - Date.now()));
  p.timer.unref();
  pendingLeaves.set(key, p);

  const room = await getRoom(p.roomId);
  if (!room) return;
  // Dropped: shown as away in the room
  if (p.how === "dropped") {
    let changed = false;
    for (const e of room.participants) {
      if (p.socketIds.has(e.id) && e.away !== p.leftAt) {
        e.away = p.leftAt;
        changed = true;
      }
    }
    if (changed) {
      await saveRoom(room);
      io.to(p.roomId).emit(SOCKET_EVENTS.PARTICIPANTS_UPDATE, { participants: room.participants });
    }
  }
  // The developer's last connection is gone: end the session unless they're back soon
  if (p.roomId === DEV_ROOM_ID && room.devLive && room.hostId === p.uniqueId) {
    scheduleDevAwayCheck(io, (p.how === "closed" ? CLOSED_GRACE_MS : DEV_DROP_GRACE_MS) + DEV_AWAY_MS);
  }
}

// Must be called while holding the room lock
async function finishPendingLeave(io: Server, p: PendingLeave): Promise<void> {
  const key = leaveKey(p.roomId, p.uniqueId);
  if (pendingLeaves.get(key) !== p) return; // they came back, or a newer leave replaced this one
  pendingLeaves.delete(key);
  clearTimeout(p.timer);
  await finishLeave(io, p.roomId, [...p.socketIds], p.uniqueId, p.name, p.joinedAt, p.leftAt, p.moment, p.how);
}

// Must be called while holding the room lock
// Someone else holds this name only because they're away or just closed their page:
// they've left (often it's the same person, now on another device)
async function releaseName(io: Server, roomId: string, uniqueId: string, name: string): Promise<void> {
  if (name === "Anonymous") return;
  const room = await getRoom(roomId);
  if (!room) return;
  const holders = new Set(room.participants
    .filter((e) => e.uniqueId !== uniqueId && e.name.toLowerCase() === name.toLowerCase())
    .map((e) => e.uniqueId));
  for (const holder of holders) {
    const p = pendingLeaves.get(leaveKey(roomId, holder));
    if (p) await finishPendingLeave(io, p);
  }
}

// Must be called while holding the room lock
// Entries whose connection this server doesn't have: from before a deploy or restart
// (or a disconnect that was missed). Each person becomes away from when they went
// (when this server started, if not known), or has left if that's longer ago than
// AWAY_MS. The joining person's own entries are returned for them to take over.
async function adoptStaleEntries(io: Server, roomId: string, joiningUniqueId: string): Promise<{ socketIds: string[]; joinedAt: number } | undefined> {
  const room = await getRoom(roomId);
  if (!room) return undefined;
  const sockets = await io.in(roomId).fetchSockets();
  const connected = new Set(sockets.map((s) => s.id));
  const hereNow = new Set(sockets.map((s) => s.data.uniqueId as string | undefined));
  const leaving = new Set<string>();
  for (const p of pendingLeaves.values()) if (p.roomId === roomId) for (const id of p.socketIds) leaving.add(id);

  const stale = room.participants.filter((e) => {
    if (connected.has(e.id) || leaving.has(e.id)) return false;
    if (io.sockets.sockets.get(e.id)?.connected) return false; // connected, about to join (race)
    return true;
  });
  if (!stale.length) return undefined;

  const byPerson = new Map<string, Participant[]>();
  for (const e of stale) byPerson.set(e.uniqueId, [...(byPerson.get(e.uniqueId) ?? []), e]);

  // Still here on another connection, or already leaving: these entries just go
  const quiet = new Set<string>();
  for (const [uid, entries] of byPerson) {
    if (hereNow.has(uid) || pendingLeaves.has(leaveKey(roomId, uid))) {
      for (const e of entries) quiet.add(e.id);
      byPerson.delete(uid);
    }
  }
  if (quiet.size) {
    room.participants = room.participants.filter((e) => !quiet.has(e.id));
    await saveRoom(room);
    io.to(roomId).emit(SOCKET_EVENTS.PARTICIPANTS_UPDATE, { participants: room.participants });
  }

  let own: { socketIds: string[]; joinedAt: number } | undefined;
  for (const [uid, entries] of byPerson) {
    const leftAt = Math.max(...entries.map((e) => e.away ?? BOOT_AT));
    const known = entries.map((e) => e.since).filter((t): t is number => !!t);
    const joinedAt = known.length ? Math.min(...known) : 0;
    const socketIds = entries.map((e) => e.id);
    log.socket.info("Picked up connections from before a restart", { roomId, name: entries[0].name, count: entries.length, awaySec: Math.round((Date.now() - leftAt) / 1000) });
    if (Date.now() - leftAt >= AWAY_MS) {
      await finishLeave(io, roomId, socketIds, uid, entries[0].name, joinedAt, leftAt, "", "dropped");
    } else if (uid === joiningUniqueId) {
      own = { socketIds, joinedAt };
    } else {
      await beginLeave(io, { roomId, uniqueId: uid, name: entries[0].name, joinedAt, leftAt, how: "dropped", moment: "", socketIds });
    }
  }
  return own;
}

/**
 * What the room's timer was doing when someone left, for the end of their leave line:
 * " · mid-focus, 13m left", " · on a break" or " · timer paused". The dashboard reads
 * the stay from the part before " · ".
 */
function leaveMoment(timer: TimerState | undefined, leftAt: number): string {
  if (!timer) return "";
  if (!timer.running) return " · timer paused";
  if (timer.phase !== "focus") return " · on a break";
  const leftMin = timer.phaseEndsAt ? Math.max(0, Math.round((timer.phaseEndsAt - leftAt) / 60_000)) : 0;
  return ` · mid-focus, ${leftMin}m left`;
}

// Must be called while holding the room lock
// Takes their entries off the list and, if that was the last of them, shows the leave
// in the room's activity dated `leftAt`. `moment` is leaveMoment() taken when they went.
async function finishLeave(io: Server, roomId: string, socketIds: string[], uniqueId: string, name: string, joinedAt: number, leftAt: number, moment = "", how?: LeaveHow): Promise<void> {
  try {
    const room = await getRoom(roomId);
    if (!room) return;
    const ids = new Set(socketIds);
    // Their name as last shown (they may have set one after joining)
    name = room.participants.find((e) => ids.has(e.id))?.name ?? name;
    if (uniqueId && joinedAt) {
      const lost = how === "dropped" ? " · connection lost" : "";
      logVisitor(uniqueId, `🚪 left room ${roomId} after ${formatStay(Math.max(0, leftAt - joinedAt))}${moment}${lost}`, name);
    }

    const before = room.participants.length;
    room.participants = room.participants.filter((e) => !ids.has(e.id));
    const removed = room.participants.length < before;
    const gone = removed && !room.participants.some((e) => e.uniqueId === uniqueId);
    // Joins aren't shown for people who never set a name, so neither are their leaves
    if (gone && name !== "Anonymous") pushActivity(room, "leave", uniqueId, name, undefined, leftAt);
    if (removed) await saveRoom(room);

    io.to(roomId).emit(SOCKET_EVENTS.PARTICIPANTS_UPDATE, { participants: room.participants });
    if (gone) await emitRoomState(io, roomId, room);
  } catch (err) {
    log.socket.error("Disconnect cleanup error", { error: String(err) });
  }
}

// Must be called while holding the room lock
// One of several connections of someone who's still here: its entry just goes
async function dropConnection(io: Server, roomId: string, socketId: string): Promise<void> {
  const participants = await removeParticipant(roomId, socketId);
  io.to(roomId).emit(SOCKET_EVENTS.PARTICIPANTS_UPDATE, { participants });
}

// ============================================
// Work-with-dev room: live sessions
// ============================================

let devAwayTimer: NodeJS.Timeout | null = null;
// People (other than the developer) who joined during the current session, for the log line at the end
const devSessionVisitors = new Set<string>();

function cancelDevAwayCheck(): void {
  if (devAwayTimer) clearTimeout(devAwayTimer);
  devAwayTimer = null;
}

function scheduleDevAwayCheck(io: Server, delayMs: number): void {
  cancelDevAwayCheck();
  devAwayTimer = setTimeout(() => {
    devAwayTimer = null;
    withRoomLock(DEV_ROOM_ID, async () => {
      const room = await getRoom(DEV_ROOM_ID);
      if (!room?.devLive) return;
      // Back on any connection (being listed as away doesn't count)
      if (room.hostId && await liveConnections(io, DEV_ROOM_ID, room.hostId) > 0) return;
      await endDevLive(io, room, "developer left");
    }).catch((err) => log.socket.error("Dev away check error", { error: String(err) }));
  }, delayMs);
  devAwayTimer.unref();
}

// Must be called while holding the dev room lock
async function endDevLive(io: Server, room: RoomState, why: string): Promise<void> {
  const since = room.devLive?.since ?? Date.now();
  room.devLive = null;
  // The next session starts clean: no chat, no leftover visitor task lists, timer back to the start
  room.messages = [];
  room.userTodos = room.hostId && room.userTodos[room.hostId] ? { [room.hostId]: room.userTodos[room.hostId] } : {};
  room.timer = getInitialTimerState(room.settings);
  await saveRoom(room);
  scheduleAutoAdvance(io, DEV_ROOM_ID, room.timer);
  cancelDevAwayCheck();
  await emitRoomState(io, DEV_ROOM_ID, room);
  log.server.info("Dev room session ended", { why, after: formatStay(Date.now() - since), visitors: devSessionVisitors.size });
  devSessionVisitors.clear();
}

/** On startup: a session that was live before a restart ends unless the developer reconnects */
export async function resumeDevRoom(io: Server): Promise<void> {
  const room = await ensureDevRoom();
  if (room?.devLive) scheduleDevAwayCheck(io, DEV_DROP_GRACE_MS + DEV_AWAY_MS);
}

// ============================================
// Server-side phase transitions
// ============================================
// The server ends each phase when its time is up, so the room moves on even if
// nobody who saw the timer start is still connected.

const phaseTimers = new Map<string, NodeJS.Timeout>();

function scheduleAutoAdvance(io: Server, roomId: string, timer: TimerState | undefined): void {
  const existing = phaseTimers.get(roomId);
  if (existing) clearTimeout(existing);
  phaseTimers.delete(roomId);

  if (!timer?.running || !timer.phaseEndsAt) return;

  const handle = setTimeout(() => {
    phaseTimers.delete(roomId);
    withRoomLock(roomId, () => advanceIfDue(io, roomId)).catch((err) => {
      log.socket.error("Auto-advance error", { error: String(err), roomId });
    });
  }, Math.max(0, timer.phaseEndsAt - Date.now()));
  handle.unref();
  phaseTimers.set(roomId, handle);
}

// Must be called while holding the room lock
async function advanceIfDue(io: Server, roomId: string): Promise<void> {
  const room = await getRoom(roomId);
  if (!room) return;

  const { running, phaseEndsAt, phase } = room.timer;
  if (!running || !phaseEndsAt || phaseEndsAt > Date.now()) {
    // Paused or changed since this was scheduled
    scheduleAutoAdvance(io, roomId, room.timer);
    return;
  }

  const timer = await skipPhase(roomId, "system", "Timer", {
    expectedPhase: phase,
    expectedPhaseEndsAt: phaseEndsAt,
    expectedRunning: true,
  });
  if (!timer) return;

  io.to(roomId).emit(SOCKET_EVENTS.TIMER_UPDATE, { timer });
  const updatedRoom = await getRoom(roomId);
  if (updatedRoom) {
    await emitRoomState(io, roomId, updatedRoom);
  }
  scheduleAutoAdvance(io, roomId, timer);
  log.socket.info("Phase auto-advanced", { roomId, from: phase, to: timer.phase });

  // Usage trace, after the room is updated so it can never hold up the timer: one line
  // per person who was there when a focus session ran to the end (people who are
  // away, or whose page just closed, don't count)
  if (phase === "focus") {
    try {
      const leaving = new Set([...pendingLeaves.values()].filter((p) => p.roomId === roomId).map((p) => p.uniqueId));
      const seen = new Set<string>();
      const min = Math.round((room.settings.focusSec + (room.timer.addedSec ?? 0)) / 60);
      for (const p of room.participants) {
        if (!p.uniqueId || seen.has(p.uniqueId) || leaving.has(p.uniqueId)) continue;
        seen.add(p.uniqueId);
        logVisitor(p.uniqueId, `🍅 finished a ${min}-min focus in room ${roomId}`, p.name);
      }
    } catch (err) {
      log.socket.warn("Focus-finished trace failed", { error: String(err), roomId });
    }
  }
}

export function setupSocketHandlers(io: Server): void {
  io.on("connection", (socket: Socket) => {
    log.socket.info("Client connected", { socketId: socket.id.slice(-6) });

    let currentRoomId: string | null = null;
    let currentUserName: string = "Anonymous";
    let currentUniqueId: string = "";
    let joinedAt = 0;

    // What each room action looks like in the visitor trace (logged on every attempt)
    const ACTION_LABEL: Record<string, (p: unknown) => string | null> = {
      [SOCKET_EVENTS.TIMER_START]: () => "▶️ started the timer",
      [SOCKET_EVENTS.TIMER_PAUSE]: () => "⏸️ paused the timer",
      [SOCKET_EVENTS.TIMER_RESET]: () => "🔄 reset the timer",
      [SOCKET_EVENTS.TIMER_SKIP]: (p) => ((p as { source?: string } | undefined)?.source === "auto" ? null : "⏭️ skipped the phase"),
      [SOCKET_EVENTS.TIMER_ADD_TIME]: (p) => `➕ added ${Math.round(Number((p as { seconds?: unknown } | undefined)?.seconds) / 60) || "?"} min`,
      [SOCKET_EVENTS.UPDATE_SETTINGS]: (p) => `⚙️ changed settings ${JSON.stringify(p ?? {}).slice(0, 120)}`,
      [SOCKET_EVENTS.UPDATE_SCHEDULE]: (p) => (p ? "📅 set a schedule" : "📅 removed the schedule"),
      [SOCKET_EVENTS.SEND_MESSAGE]: () => "💬 sent a chat message",
      [SOCKET_EVENTS.TODO_ADD]: () => "📝 added a task",
      [SOCKET_EVENTS.TODO_UPDATE]: (p) => ((p as { completed?: unknown } | undefined)?.completed === true ? "✅ completed a task" : "📝 edited a task"),
      [SOCKET_EVENTS.TODO_DELETE]: () => "🗑️ deleted a task",
      [SOCKET_EVENTS.TODO_SET_ACTIVE]: () => "🎯 picked a task to work on",
      [SOCKET_EVENTS.TODO_SET_VISIBILITY]: () => "👁️ changed task visibility",
      [SOCKET_EVENTS.UPDATE_NAME]: (p) => `✏️ set their name to "${String((p as { name?: unknown } | undefined)?.name ?? "").slice(0, 40)}"`,
    };

    // Silent library (public, schedule-driven rooms): see library.ts
    setupLibraryHandlers(io, socket, rateLimited);

    // Clock sync: clients measure their offset from server time (see frontend lib/clock.ts)
    socket.on("time_sync", (ack: unknown) => {
      if (typeof ack === "function") ack(Date.now());
    });

    // Register a handler that runs under its room's lock (see room-lock.ts)
    const on = <P>(event: string, handler: (payload: P) => Promise<void>) => {
      socket.on(event, (payload: P) => {
        // Removed from the work-with-dev room: ignore anything else they send
        if (socket.data.removed && event !== "disconnect") return;
        const label = currentUniqueId ? ACTION_LABEL[event]?.(payload) : null;
        if (label) logVisitor(currentUniqueId, `${label} in room ${currentRoomId}`, currentUserName);
        const roomId = event === SOCKET_EVENTS.JOIN_ROOM
          ? sanitizeRoomId((payload as { roomId?: unknown } | undefined)?.roomId)
          : currentRoomId;
        return roomId ? withRoomLock(roomId, () => handler(payload)) : handler(payload);
      });
    };

    // ========================================
    // Join Room
    // ========================================
    on(SOCKET_EVENTS.JOIN_ROOM, async (payload: JoinRoomPayload) => {
      if (rateLimited(socket)) return;

      const roomId = sanitizeRoomId(payload?.roomId);
      let name = sanitizeName(payload?.name) || "Anonymous";
      const uniqueId = sanitizeUniqueId(payload?.uniqueId);

      if (!roomId || !uniqueId) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: "Invalid room ID or user ID" });
        return;
      }

      try {
        let room = roomId === DEV_ROOM_ID ? await ensureDevRoom() : await getRoom(roomId);

        if (!room) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Room not found", code: "ROOM_NOT_FOUND" });
          return;
        }

        // A uniqueId is public (other clients see it), so the first browser to join
        // with a secret claims it; later joins must present the same secret.
        const secret = sanitizeUserSecret(payload?.secret);
        const knownHash = room.userSecrets?.[uniqueId];
        if (knownHash && (!secret || hashSecret(secret) !== knownHash)) {
          log.security.warn("Join rejected: uniqueId secret mismatch", { roomId });
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Could not verify your identity for this room" });
          return;
        }

        // Work-with-dev room: the developer can always come in (to go live); everyone
        // else only while a session is live, unless the developer removed them
        const isDevHost = roomId === DEV_ROOM_ID && isDevHostSecret(secret);
        if (roomId === DEV_ROOM_ID) {
          if (isDevHost) {
            name = DEV_NAME;
            // A leftover entry from this browser under an older id would block the fixed name
            const stale = room.participants.filter(p => p.name === DEV_NAME && p.uniqueId !== uniqueId);
            if (room.hostId !== uniqueId || room.settings.mode !== "host" || stale.length) {
              room.hostId = uniqueId;
              room.settings = { ...room.settings, mode: "host" };
              room.participants = room.participants.filter(p => !stale.includes(p));
              await saveRoom(room);
            }
            cancelDevAwayCheck();
          } else if (room.devBlocked?.includes(uniqueId)) {
            socket.emit(SOCKET_EVENTS.ERROR, { message: "You were removed from this session", code: "REMOVED" });
            return;
          } else if (!room.devLive) {
            socket.emit(SOCKET_EVENTS.ERROR, { message: "The developer isn't live right now", code: "DEV_OFFLINE" });
            return;
          } else if (isReservedDevName(name)) {
            socket.emit(SOCKET_EVENTS.ERROR, { message: "That name is reserved here, please pick another", code: "NAME_TAKEN" });
            return;
          }
        }

        if (!knownHash && secret) {
          room.userSecrets = { ...room.userSecrets, [uniqueId]: hashSecret(secret) };
          await saveRoom(room);
        }

        // This connection already joined (a repeated join): nothing new to announce
        const alreadyHere = socket.rooms.has(roomId);
        // Entries left from before a restart; theirs come back to them below
        const ownStale = await adoptStaleEntries(io, roomId, uniqueId);
        await releaseName(io, roomId, uniqueId, name);
        // Back while away, or right after a reload: take over their place quietly
        const pending = takePendingLeave(roomId, uniqueId);
        const resumed = pending ?? (ownStale && { ...ownStale, leftAt: BOOT_AT });
        // Another tab or device of theirs is already here: same visit, no join
        const otherTabs = resumed || alreadyHere ? 0 : await liveConnections(io, roomId, uniqueId, socket.id);
        const result = await addParticipant(roomId, socket.id, uniqueId, name, {
          replace: resumed ? [...resumed.socketIds] : [],
          announce: !resumed && !alreadyHere && otherTabs === 0,
        });

        if (!result.success) {
          // Their old place stays theirs while the away time runs
          if (pending) await beginLeave(io, { ...pending, socketIds: [...pending.socketIds] });
          else if (ownStale) await beginLeave(io, { roomId, uniqueId, name, joinedAt: ownStale.joinedAt, leftAt: BOOT_AT, how: "dropped", moment: "", socketIds: ownStale.socketIds });
          socket.emit(SOCKET_EVENTS.ERROR, {
            message: result.error || "Failed to join room",
            code: "NAME_TAKEN"
          });
          return;
        }

        socket.join(roomId);
        socket.data.uniqueId = uniqueId;
        socket.data.devHost = isDevHost;
        if (roomId === DEV_ROOM_ID && !isDevHost) devSessionVisitors.add(uniqueId);
        markCrawler(uniqueId, socket.handshake.headers["user-agent"]);
        currentRoomId = roomId;
        currentUserName = name;
        currentUniqueId = uniqueId;

        await ensureUserTodos(roomId, uniqueId, currentUserName);
        room = await getRoom(roomId);

        // Catch up on a phase that ended while nobody was here (or the server restarted)
        if (room?.timer.running) {
          if (room.timer.phaseEndsAt && room.timer.phaseEndsAt <= Date.now()) {
            await advanceIfDue(io, roomId);
            room = await getRoom(roomId);
          } else if (!phaseTimers.has(roomId)) {
            scheduleAutoAdvance(io, roomId, room.timer);
          }
        }

        if (room) socket.emit(SOCKET_EVENTS.ROOM_STATE, roomForUser(room, uniqueId));

        if (name !== "Anonymous") {
          await emitRoomState(io, roomId, room);
        } else {
          io.to(roomId).emit(SOCKET_EVENTS.PARTICIPANTS_UPDATE, { participants: room?.participants || [] });
        }

        if (resumed) {
          // Same visit continuing: keep its start time, no new join in the stats or the visitor log
          joinedAt = resumed.joinedAt || result.since || Date.now();
          const awayMs = Date.now() - resumed.leftAt;
          log.socket.info("Back in the room", { roomId, name, awaySec: Math.round(awayMs / 1000) });
          if (awayMs >= 60_000) logVisitor(uniqueId, `↩️ back in room ${roomId} after ${formatStay(awayMs)} away`, name);
        } else if (alreadyHere || otherTabs > 0) {
          joinedAt = result.since || Date.now();
        } else {
          track("room_joins", uniqueId);
          joinedAt = result.since || Date.now();
          void logJoin(`room ${roomId}`, uniqueId, name);
          log.socket.info("User joined room", { roomId, name, socketId: socket.id.slice(-6) });
        }
      } catch (err) {
        log.socket.error("Join room error", { error: String(err), roomId });
        socket.emit(SOCKET_EVENTS.ERROR, { message: "Failed to join room" });
      }
    });

    // ========================================
    // Spectate (view-only: stream overlay / Notion embed)
    // ========================================
    // Joins the room's broadcast channel without becoming a participant, so the
    // overlay isn't counted as a person and can't control anything. Every control
    // handler requires currentRoomId, which a spectator never sets.
    on(SOCKET_EVENTS.SPECTATE_ROOM, async (payload: { roomId?: unknown }) => {
      if (rateLimited(socket)) return;
      if (currentRoomId) return;

      const roomId = sanitizeRoomId(payload?.roomId);
      if (!roomId) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: "Invalid room ID" });
        return;
      }

      try {
        const room = await getRoom(roomId);
        if (!room) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Room not found", code: "ROOM_NOT_FOUND" });
          return;
        }
        socket.join(roomId);
        socket.data.spectator = true;
        socket.emit(SOCKET_EVENTS.ROOM_STATE, roomForUser(room, undefined));
        track("embed_views");
      } catch (err) {
        log.socket.error("Spectate error", { error: String(err), roomId });
      }
    });

    // ========================================
    // Update Name
    // ========================================
    on(SOCKET_EVENTS.UPDATE_NAME, async (payload: UpdateNamePayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId || !currentUniqueId) return;

      const name = sanitizeName(payload?.name);
      if (!name) return;

      // Work-with-dev room: the developer keeps their fixed name; nobody else can take a lookalike
      if (currentRoomId === DEV_ROOM_ID) {
        if (socket.data.devHost) return;
        if (isReservedDevName(name)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "That name is reserved here, please pick another", code: "NAME_TAKEN" });
          return;
        }
      }

      try {
        await releaseName(io, currentRoomId, currentUniqueId, name);
        const result = await updateParticipantName(
          currentRoomId,
          socket.id,
          currentUniqueId,
          name
        );

        if (!result.success) {
          socket.emit(SOCKET_EVENTS.ERROR, {
            message: result.error || "Failed to update name",
            code: "NAME_TAKEN"
          });
          return;
        }

        if (currentUserName === "Anonymous" && name !== "Anonymous") {
          await addActivity(currentRoomId, "join", currentUniqueId, name);
          const updatedRoomWithHistory = await getRoom(currentRoomId);
          if (updatedRoomWithHistory) {
            await emitRoomState(io, currentRoomId, updatedRoomWithHistory);
          }
        }

        currentUserName = name;

        io.to(currentRoomId).emit(SOCKET_EVENTS.PARTICIPANTS_UPDATE, {
          participants: result.participants
        });

        const room = await getRoom(currentRoomId);
        if (room) {
          await emitTodos(io, currentRoomId, room.userTodos);
        }

        log.socket.info("Name updated", { socketId: socket.id.slice(-6), newName: name });
      } catch (err) {
        log.socket.error("Update name error", { error: String(err) });
        socket.emit(SOCKET_EVENTS.ERROR, { message: "Failed to update name" });
      }
    });

    // ========================================
    // Timer Controls
    // ========================================
    on(SOCKET_EVENTS.TIMER_START, async () => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      try {
        const room = await getRoom(currentRoomId);
        if (!room) return;

        if (!canControl(room, currentUniqueId)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Only the host can control the timer" });
          return;
        }

        const timer = await startTimer(currentRoomId, socket.id, currentUserName);
        if (timer) {
          io.to(currentRoomId).emit(SOCKET_EVENTS.TIMER_UPDATE, { timer });
          scheduleAutoAdvance(io, currentRoomId, timer);
          const updatedRoom = await getRoom(currentRoomId);
          if (updatedRoom) {
            await emitRoomState(io, currentRoomId, updatedRoom);
          }
        }
      } catch (err) {
        log.socket.error("Timer start error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TIMER_PAUSE, async () => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      try {
        const room = await getRoom(currentRoomId);
        if (!room) return;

        if (!canControl(room, currentUniqueId)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Only the host can control the timer" });
          return;
        }

        const timer = await pauseTimer(currentRoomId, socket.id, currentUserName);
        if (timer) {
          io.to(currentRoomId).emit(SOCKET_EVENTS.TIMER_UPDATE, { timer });
          scheduleAutoAdvance(io, currentRoomId, timer);
          const updatedRoom = await getRoom(currentRoomId);
          if (updatedRoom) {
            await emitRoomState(io, currentRoomId, updatedRoom);
          }
        }
      } catch (err) {
        log.socket.error("Timer pause error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TIMER_RESET, async () => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      try {
        const room = await getRoom(currentRoomId);
        if (!room) return;

        if (!canControl(room, currentUniqueId)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Only the host can control the timer" });
          return;
        }

        const timer = await resetTimer(currentRoomId, socket.id, currentUserName);
        if (timer) {
          io.to(currentRoomId).emit(SOCKET_EVENTS.TIMER_UPDATE, { timer });
          scheduleAutoAdvance(io, currentRoomId, timer);
          const updatedRoom = await getRoom(currentRoomId);
          if (updatedRoom) {
            await emitRoomState(io, currentRoomId, updatedRoom);
          }
        }
      } catch (err) {
        log.socket.error("Timer reset error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TIMER_ADD_TIME, async (payload?: { seconds?: unknown }) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      const seconds = Math.floor(Number(payload?.seconds));
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > MAX_ADD_TIME_SEC) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: "Invalid amount of time" });
        return;
      }

      try {
        const room = await getRoom(currentRoomId);
        if (!room) return;

        if (!canControl(room, currentUniqueId)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Only the host can control the timer" });
          return;
        }

        const timer = await addTime(currentRoomId, socket.id, currentUserName, seconds);
        if (timer) {
          io.to(currentRoomId).emit(SOCKET_EVENTS.TIMER_UPDATE, { timer });
          scheduleAutoAdvance(io, currentRoomId, timer);
          const updatedRoom = await getRoom(currentRoomId);
          if (updatedRoom) {
            await emitRoomState(io, currentRoomId, updatedRoom);
          }
        }
      } catch (err) {
        log.socket.error("Timer add time error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TIMER_SKIP, async (payload?: { source?: "auto" | "manual" }) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      try {
        const room = await getRoom(currentRoomId);
        if (!room) return;

        if (!canControl(room, currentUniqueId)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Only the host can control the timer" });
          return;
        }

        const source = payload?.source || "manual";
        const phaseEndsAt = room.timer.phaseEndsAt;
        const now = Date.now();
        const remainingMs = phaseEndsAt ? phaseEndsAt - now : null;
        const AUTO_SKIP_GRACE_MS = 2000;

        if (
          source === "auto" &&
          (!room.timer.running || !phaseEndsAt || (remainingMs !== null && remainingMs > AUTO_SKIP_GRACE_MS))
        ) {
          return;
        }

        const timer = await skipPhase(
          currentRoomId,
          socket.id,
          currentUserName,
          source === "auto"
            ? {
              expectedPhase: room.timer.phase,
              expectedPhaseEndsAt: room.timer.phaseEndsAt,
              expectedRunning: room.timer.running,
            }
            : undefined
        );
        if (timer) {
          io.to(currentRoomId).emit(SOCKET_EVENTS.TIMER_UPDATE, { timer });
          scheduleAutoAdvance(io, currentRoomId, timer);
          if (source === "manual") {
            const updatedRoom = await getRoom(currentRoomId);
            if (updatedRoom) {
              await emitRoomState(io, currentRoomId, updatedRoom);
            }
          }
        }
      } catch (err) {
        log.socket.error("Timer skip error", { error: String(err) });
      }
    });

    // ========================================
    // Settings Update
    // ========================================
    on(SOCKET_EVENTS.UPDATE_SETTINGS, async (payload: Partial<RoomSettings>) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      try {
        const room = await getRoom(currentRoomId);
        if (!room) return;

        if (!canControl(room, currentUniqueId)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Only the host can change settings" });
          return;
        }

        const cleanSettings = sanitizeSettings(payload);
        if (!cleanSettings) return;

        const settings = await updateSettings(currentRoomId, cleanSettings as Partial<RoomSettings>);
        if (settings) {
          const updatedRoom = await getRoom(currentRoomId);
          await emitRoomState(io, currentRoomId, updatedRoom);
          io.to(currentRoomId).emit(SOCKET_EVENTS.TIMER_UPDATE, { timer: updatedRoom?.timer });
          scheduleAutoAdvance(io, currentRoomId, updatedRoom?.timer);
        }
      } catch (err) {
        log.socket.error("Settings update error", { error: String(err) });
      }
    });

    // ========================================
    // Session schedule (shown in the room, exported to calendars)
    // ========================================
    on(SOCKET_EVENTS.UPDATE_SCHEDULE, async (payload: unknown) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      try {
        const room = await getRoom(currentRoomId);
        if (!room) return;
        if (!canControl(room, currentUniqueId)) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Only the host can change the schedule" });
          return;
        }
        const schedule = sanitizeSchedule(payload);
        if (schedule === undefined) {
          socket.emit(SOCKET_EVENTS.ERROR, { message: "Invalid schedule" });
          return;
        }
        const updated = await setSchedule(currentRoomId, schedule);
        if (updated) {
          track("schedules_set");
          await emitRoomState(io, currentRoomId, updated);
        }
      } catch (err) {
        log.socket.error("Schedule update error", { error: String(err) });
      }
    });

    // ========================================
    // Chat Messages
    // ========================================
    on(SOCKET_EVENTS.SEND_MESSAGE, async (payload: SendMessagePayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId) return;

      if (!chatMessageLimiter.consume(socket.id)) {
        socket.emit(SOCKET_EVENTS.ERROR, { message: "Sending messages too fast" });
        return;
      }

      try {
        const text = sanitizeMessage(payload?.text);
        if (!text) return;

        const message: ChatMessage = {
          id: `${socket.id}-${Date.now()}`,
          senderId: socket.id,
          senderUniqueId: currentUniqueId,
          senderName: currentUserName,
          text,
          timestamp: Date.now(),
        };

        const savedMessage = await addMessage(currentRoomId, message);
        if (savedMessage) track("messages_sent");
        if (savedMessage) {
          io.to(currentRoomId).emit(SOCKET_EVENTS.NEW_MESSAGE, { message: savedMessage });
        }
      } catch (err) {
        log.socket.error("Send message error", { error: String(err) });
      }
    });

    // ========================================
    // Todo Operations
    // ========================================
    on(SOCKET_EVENTS.TODO_ADD, async (payload: TodoAddPayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId || !currentUniqueId) return;

      try {
        const text = sanitizeTodoText(payload?.text);
        if (!text) return;

        const userTodos = await addTodo(currentRoomId, currentUniqueId, currentUserName, text);
        if (userTodos) {
          await emitTodos(io, currentRoomId, userTodos);
        }
      } catch (err) {
        log.socket.error("Todo add error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TODO_UPDATE, async (payload: TodoUpdatePayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId || !currentUniqueId) return;

      try {
        if (!isValidTodoId(payload?.todoId)) return;

        const updates: { text?: string; completed?: boolean } = {};
        if (payload.text !== undefined) {
          const cleanText = sanitizeTodoText(payload.text);
          if (cleanText) updates.text = cleanText;
        }
        if (isValidBoolean(payload.completed)) {
          updates.completed = payload.completed;
        }
        if (Object.keys(updates).length === 0) return;

        const userTodos = await updateTodo(currentRoomId, currentUniqueId, payload.todoId, updates);
        if (userTodos) {
          await emitTodos(io, currentRoomId, userTodos);
        }
      } catch (err) {
        log.socket.error("Todo update error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TODO_DELETE, async (payload: TodoDeletePayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId || !currentUniqueId) return;

      try {
        if (!isValidTodoId(payload?.todoId)) return;

        const userTodos = await deleteTodo(currentRoomId, currentUniqueId, payload.todoId);
        if (userTodos) {
          await emitTodos(io, currentRoomId, userTodos);
        }
      } catch (err) {
        log.socket.error("Todo delete error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TODO_SET_ACTIVE, async (payload: TodoSetActivePayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId || !currentUniqueId) return;

      try {
        const todoId = payload?.todoId;
        if (todoId !== null && !isValidTodoId(todoId)) return;

        const userTodos = await setActiveTodo(currentRoomId, currentUniqueId, todoId);
        if (userTodos) {
          await emitTodos(io, currentRoomId, userTodos);
        }
      } catch (err) {
        log.socket.error("Todo set active error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TODO_SET_VISIBILITY, async (payload: TodoSetVisibilityPayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId || !currentUniqueId) return;

      try {
        if (!isValidBoolean(payload?.isPublic)) return;

        const userTodos = await setTodoVisibility(currentRoomId, currentUniqueId, payload.isPublic, currentUserName);
        if (userTodos) {
          await emitTodos(io, currentRoomId, userTodos);
        }
      } catch (err) {
        log.socket.error("Todo visibility error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.TODO_REORDER, async (payload: TodoReorderPayload) => {
      if (rateLimited(socket)) return;
      if (!currentRoomId || !currentUniqueId) return;

      try {
        const todoIds = payload?.todoIds;
        if (!Array.isArray(todoIds) || todoIds.length > 100) return;
        if (!todoIds.every(id => typeof id === "string" && id.length < 100)) return;

        const userTodos = await reorderTodos(currentRoomId, currentUniqueId, todoIds);
        if (userTodos) {
          await emitTodos(io, currentRoomId, userTodos);
        }
      } catch (err) {
        log.socket.error("Todo reorder error", { error: String(err) });
      }
    });

    // ========================================
    // Work-with-dev room (developer only)
    // ========================================
    const devHostIn = () => currentRoomId === DEV_ROOM_ID && socket.data.devHost === true;

    on(SOCKET_EVENTS.DEV_GO_LIVE, async () => {
      if (rateLimited(socket) || !devHostIn()) return;
      try {
        const room = await getRoom(DEV_ROOM_ID);
        if (!room || room.devLive) return;
        // A fresh session: empty chat and history
        room.devLive = { since: Date.now() };
        room.hostId = currentUniqueId;
        room.settings = { ...room.settings, mode: "host" };
        room.messages = [];
        room.history = [];
        await saveRoom(room);
        devSessionVisitors.clear();
        cancelDevAwayCheck();
        await emitRoomState(io, DEV_ROOM_ID, room);
        log.server.info("Dev room is live");
      } catch (err) {
        log.socket.error("Dev go live error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.DEV_END_LIVE, async () => {
      if (rateLimited(socket) || !devHostIn()) return;
      try {
        const room = await getRoom(DEV_ROOM_ID);
        if (room?.devLive) await endDevLive(io, room, "ended by the developer");
      } catch (err) {
        log.socket.error("Dev end live error", { error: String(err) });
      }
    });

    on(SOCKET_EVENTS.DEV_DELETE_MESSAGE, async (payload: { messageId?: unknown }) => {
      if (rateLimited(socket) || !devHostIn()) return;
      const messageId = typeof payload?.messageId === "string" ? payload.messageId.slice(0, 120) : "";
      if (!messageId) return;
      try {
        const room = await getRoom(DEV_ROOM_ID);
        if (!room) return;
        const before = room.messages.length;
        room.messages = room.messages.filter(m => m.id !== messageId);
        if (room.messages.length === before) return;
        await saveRoom(room);
        await emitRoomState(io, DEV_ROOM_ID, room);
      } catch (err) {
        log.socket.error("Dev delete message error", { error: String(err) });
      }
    });

    // Removes someone for good: their messages and tasks go too, and they can't rejoin
    on(SOCKET_EVENTS.DEV_REMOVE_PERSON, async (payload: { uniqueId?: unknown }) => {
      if (rateLimited(socket) || !devHostIn()) return;
      const target = sanitizeUniqueId(payload?.uniqueId);
      if (!target || target === currentUniqueId) return;
      try {
        const room = await getRoom(DEV_ROOM_ID);
        if (!room) return;
        room.devBlocked = [...(room.devBlocked ?? []).filter(id => id !== target), target].slice(-500);
        room.participants = room.participants.filter(p => p.uniqueId !== target);
        room.messages = room.messages.filter(m => m.senderUniqueId !== target);
        delete room.userTodos[target];
        await saveRoom(room);
        takePendingLeave(DEV_ROOM_ID, target);

        for (const s of await io.in(DEV_ROOM_ID).fetchSockets()) {
          if (s.data.uniqueId !== target) continue;
          s.data.removed = true;
          s.emit(SOCKET_EVENTS.ERROR, { message: "You were removed from this session", code: "REMOVED" });
          s.leave(DEV_ROOM_ID);
        }
        io.to(DEV_ROOM_ID).emit(SOCKET_EVENTS.PARTICIPANTS_UPDATE, { participants: room.participants });
        await emitRoomState(io, DEV_ROOM_ID, room);
        logVisitor(target, "🚫 was removed from the work-with-dev room");
      } catch (err) {
        log.socket.error("Dev remove person error", { error: String(err) });
      }
    });

    // ========================================
    // Disconnect
    // ========================================
    on("disconnect", async (reason: string) => {
      log.socket.info("Client disconnected", {
        socketId: socket.id.slice(-6),
        reason,
        roomId: currentRoomId,
        user: currentUserName,
      });
      if (!currentRoomId) return;

      const roomId = currentRoomId;
      const uniqueId = currentUniqueId;
      const name = currentUserName;
      const leftAt = Date.now();
      // A deploy or restart: the next server picks up this room list as it is
      if (shuttingDown) return;
      // What the timer was doing right now, for the leave line (written later)
      const moment = leaveMoment((await getRoom(roomId).catch(() => null))?.timer, leftAt);

      // Removed from the work-with-dev room: already off the list
      if (socket.data.removed || !uniqueId) {
        await finishLeave(io, roomId, [socket.id], uniqueId, name, joinedAt, leftAt, moment);
        return;
      }

      // Another tab or device of theirs is still here: only this connection goes
      if (await liveConnections(io, roomId, uniqueId, socket.id) > 0) {
        await dropConnection(io, roomId, socket.id);
        return;
      }

      // Their last connection: the page closed it on purpose (tab closed, left the
      // room page, a reload), or it dropped and they're away
      const how: LeaveHow = reason === "client namespace disconnect" || reason === "server namespace disconnect" ? "closed" : "dropped";
      await beginLeave(io, { roomId, uniqueId, name, joinedAt, leftAt, how, moment, socketIds: [socket.id] });
    });
  });
}
