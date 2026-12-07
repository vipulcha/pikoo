// ============================================
// Pikoo - Redis Store for Room State
// ============================================

import Redis from "ioredis";
import {
  RoomState,
  RoomSettings,
  TimerState,
  Participant,
  ChatMessage,
  TodoItem,
  UserTodos,
  DEFAULT_SETTINGS,
  getInitialTimerState,
  getPhaseDuration,
  Phase,
  ActivityLog,
  ActivityType,
  RoomSchedule,
} from "./types.js";
import { log } from "./logger.js";
import { track } from "./stats.js";

const MAX_MESSAGES = 100; // Keep last 100 messages per room
const MAX_HISTORY = 50; // Keep last 50 activity logs per room

// Rooms are kept for 30 days after their last change, so links pinned in a
// Discord channel or calendar invite keep working between sessions
const ROOM_TTL = 60 * 60 * 24 * 30;

// In-memory fallback if Redis is not available
const memoryStore = new Map<string, RoomState>();

let redis: Redis | null = null;

export function getRedis(): Redis | null {
  return redis;
}

export function initRedis(): Redis | null {
  const redisUrl = process.env.REDIS_URL;

  if (!redisUrl) {
    log.store.warn("No REDIS_URL found, using in-memory store (not for production!)");
    return null;
  }

  try {
    redis = new Redis(redisUrl);
    redis.on("error", (err) => {
      log.store.error("Redis error", { error: String(err) });
    });
    redis.on("connect", () => {
      log.store.info("Connected to Redis");
    });
    return redis;
  } catch (err) {
    log.store.error("Failed to connect to Redis", { error: String(err) });
    return null;
  }
}

// ============================================
// Room Operations
// ============================================

export async function createRoom(
  roomId: string,
  settings: Partial<RoomSettings> = {},
  hostId: string | null = null,
  opts: { exclusive?: boolean } = {}
): Promise<RoomState | null> {
  const fullSettings: RoomSettings = { ...DEFAULT_SETTINGS, ...settings };

  const room: RoomState = {
    id: roomId,
    settings: fullSettings,
    timer: getInitialTimerState(fullSettings),
    hostId,
    createdAt: Date.now(),
    participants: [],
    messages: [],
    userTodos: {},
    history: [],
  };

  // exclusive: never overwrite an existing room (custom links); null if the id is taken
  if (opts.exclusive) {
    if (redis) {
      if (roomCache.has(roomId)) return null;
      const ok = await redis.set(roomKey(roomId), JSON.stringify(room), "EX", ROOM_TTL, "NX");
      if (!ok) return null;
      cacheRoom(roomId, JSON.stringify(room));
      return room;
    }
    if (memoryStore.has(roomId)) return null;
  }
  await saveRoom(room);
  return room;
}

// ============================================
// Room cache
// ============================================
// Redis can be far from this server (each call has cost ~280ms in production),
// and joining a room used to make ~10 calls in a row. So rooms are read from an
// in-process copy, and writes update the copy at once and reach Redis in the
// background, in order, with back-to-back writes merged into one. Redis stays
// the durable store: a room nobody has used for a while is dropped from memory
// and read back from Redis the next time. This relies on one backend instance
// owning every room, which the room lock (room-lock.ts) already assumes.

const roomKey = (id: string) => `room:${id}`;
const roomCache = new Map<string, { json: string; usedAt: number }>();
const pendingWrites = new Map<string, string | null>(); // latest JSON to write, null = delete
const flushing = new Map<string, Promise<void>>();
const CACHE_IDLE_MS = 30 * 60_000;
// Bumped on every save or delete, so a Redis read that was in flight while the
// room changed can tell that its answer is out of date
const changeCount = new Map<string, number>();
const bump = (id: string) => changeCount.set(id, (changeCount.get(id) ?? 0) + 1);

function cacheRoom(id: string, json: string) {
  roomCache.set(id, { json, usedAt: Date.now() });
}

function queueWrite(id: string, json: string | null) {
  pendingWrites.set(id, json);
  if (!flushing.has(id)) {
    const p = flushRoom(id).finally(() => flushing.delete(id));
    flushing.set(id, p);
  }
}

// Writes the latest pending version of a room until none is left. A failed
// write is retried (unless a newer version replaced it) with growing waits.
async function flushRoom(id: string): Promise<void> {
  let delay = 500;
  while (redis && pendingWrites.has(id)) {
    const json = pendingWrites.get(id)!;
    pendingWrites.delete(id);
    try {
      if (json === null) await redis.del(roomKey(id));
      else await redis.setex(roomKey(id), ROOM_TTL, json);
      delay = 500;
    } catch (err) {
      log.store.error("Room write failed, retrying", { roomId: id, error: String(err) });
      if (!pendingWrites.has(id)) pendingWrites.set(id, json);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 10_000);
    }
  }
}

/** Waits for every queued room write to reach Redis (used on shutdown and in tests). */
export async function flushRoomWrites(timeoutMs = 8000): Promise<boolean> {
  const all = Promise.all([...flushing.values()]).then(() => true);
  return Promise.race([all, new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs))]);
}

/** For tests: forget the in-memory copies so the next reads come from Redis. */
export function dropRoomCache() {
  roomCache.clear();
}

// Forget rooms nobody has touched for a while (never ones with unsent writes)
setInterval(() => {
  const cutoff = Date.now() - CACHE_IDLE_MS;
  for (const [id, entry] of roomCache) {
    if (entry.usedAt < cutoff && !pendingWrites.has(id) && !flushing.has(id)) {
      roomCache.delete(id);
      changeCount.delete(id);
    }
  }
}, 5 * 60_000).unref();

export async function getRoom(roomId: string): Promise<RoomState | null> {
  if (redis) {
    const cached = roomCache.get(roomId);
    if (cached) {
      cached.usedAt = Date.now();
      return JSON.parse(cached.json); // a fresh object each time, like a Redis read
    }
    if (pendingWrites.get(roomId) === null) return null; // deleted, delete not sent yet
    const before = changeCount.get(roomId);
    const data = await redis.get(roomKey(roomId));
    // Another read may have cached it meanwhile, or it was saved or deleted while
    // we waited; in each case memory has the newer answer
    const now = roomCache.get(roomId);
    if (now) return JSON.parse(now.json);
    if (changeCount.get(roomId) !== before) return null;
    if (!data) return null;
    cacheRoom(roomId, data);
    return JSON.parse(data);
  }
  return memoryStore.get(roomId) || null;
}

export async function saveRoom(room: RoomState): Promise<void> {
  if (redis) {
    const json = JSON.stringify(room);
    bump(room.id);
    cacheRoom(room.id, json);
    queueWrite(room.id, json);
  } else {
    memoryStore.set(room.id, room);
  }
}

export async function deleteRoom(roomId: string): Promise<void> {
  if (redis) {
    bump(roomId);
    roomCache.delete(roomId);
    queueWrite(roomId, null);
  } else {
    memoryStore.delete(roomId);
  }
}

// ============================================
// Activity Operations
// ============================================

// Helper to add activity to room object in memory (no IO)
export function pushActivity(
  room: RoomState,
  type: ActivityType,
  userId: string,
  userName: string,
  details?: string,
  timestamp?: number
): void {
  if (!room.history) {
    room.history = [];
  }

  const entry: ActivityLog = {
    id: Date.now().toString() + Math.random().toString(36).substring(2, 9),
    type,
    userId,
    userName,
    timestamp: timestamp || Date.now(),
    details
  };

  // Newest first. An entry dated earlier (a leave written after the away time,
  // dated when they went) goes where it belongs rather than on top.
  const at = room.history.findIndex((e) => e.timestamp <= entry.timestamp);
  if (at === -1) room.history.push(entry);
  else room.history.splice(at, 0, entry);

  if (room.history.length > MAX_HISTORY) {
    room.history = room.history.slice(0, MAX_HISTORY);
  }
}

export async function addActivity(
  roomId: string,
  type: ActivityType,
  userId: string,
  userName: string,
  details?: string
): Promise<void> {
  const room = await getRoom(roomId);
  if (!room) return;

  pushActivity(room, type, userId, userName, details);

  await saveRoom(room);
}

// ============================================
// Timer Operations
// ============================================

export async function startTimer(
  roomId: string,
  userId: string,
  userName: string
): Promise<TimerState | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  const actionTime = Date.now();

  // Already running (e.g. two people pressed play at once): nothing to do
  if (room.timer.running) return room.timer;

  pushActivity(room, "timer_start", userId, userName, room.timer.phase, actionTime);


  const now = Date.now();
  room.timer.running = true;
  room.timer.phaseEndsAt = now + room.timer.remainingSecWhenPaused * 1000;
  room.timer.lastUpdatedAt = actionTime;

  await saveRoom(room);

  return room.timer;
}

export async function pauseTimer(
  roomId: string,
  userId: string,
  userName: string
): Promise<TimerState | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  const actionTime = Date.now();

  // Always log activity
  pushActivity(room, "timer_pause", userId, userName, room.timer.phase, actionTime);


  // If already paused, just return current state (idempotent-ish)
  if (!room.timer.running) return room.timer;

  const now = Date.now();
  const remaining = Math.max(0, Math.ceil((room.timer.phaseEndsAt! - now) / 1000));

  room.timer.running = false;
  room.timer.phaseEndsAt = null;
  room.timer.remainingSecWhenPaused = remaining;
  room.timer.lastUpdatedAt = actionTime;

  await saveRoom(room);

  return room.timer;
}

export async function resetTimer(
  roomId: string,
  userId: string,
  userName: string
): Promise<TimerState | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  const actionTime = Date.now();

  // Always log activity
  pushActivity(room, "timer_reset", userId, userName, undefined, actionTime);


  const duration = getPhaseDuration(room.timer.phase, room.settings);
  room.timer.running = false;
  room.timer.phaseEndsAt = null;
  room.timer.remainingSecWhenPaused = duration;
  room.timer.addedSec = 0;
  room.timer.lastUpdatedAt = actionTime;

  await saveRoom(room);

  return room.timer;
}

// One request adds at most 2h, and a phase can never hold more than 4h
export const MAX_ADD_TIME_SEC = 120 * 60;
export const MAX_REMAINING_SEC = 4 * 60 * 60;

export async function addTime(
  roomId: string,
  userId: string,
  userName: string,
  seconds: number
): Promise<TimerState | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  const now = Date.now();
  const current = room.timer.running && room.timer.phaseEndsAt
    ? Math.max(0, Math.ceil((room.timer.phaseEndsAt - now) / 1000))
    : room.timer.remainingSecWhenPaused;
  const added = Math.min(seconds, MAX_REMAINING_SEC - current);
  if (added <= 0) return room.timer;

  if (room.timer.running && room.timer.phaseEndsAt) {
    room.timer.phaseEndsAt += added * 1000;
  } else {
    room.timer.remainingSecWhenPaused = current + added;
  }
  room.timer.addedSec = (room.timer.addedSec ?? 0) + added;
  room.timer.lastUpdatedAt = now;

  const mins = Math.floor(added / 60);
  const secs = added % 60;
  const label = secs === 0 ? `${mins} min` : mins === 0 ? `${secs} sec` : `${mins}m ${secs}s`;
  track("time_added");
  pushActivity(room, "timer_add_time", userId, userName, `added ${label} (${room.timer.phase})`, now);

  await saveRoom(room);
  return room.timer;
}

// ISO week key like "2026-W46" (UTC)
export function isoWeekKey(t = Date.now()): string {
  const d = new Date(t);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day + 3); // Thursday of this week decides the year
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d.getTime() - firstThursday.getTime()) / 86_400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

// Everyone in the room when a focus session runs out gets its full length
// (including time added mid-session) on this week's leaderboard
function creditWeekly(room: RoomState, members: Map<string, string>, focusSec: number) {
  const key = isoWeekKey();
  const weekly = room.weekly ?? {};
  const week = weekly[key] ?? {};
  for (const [uid, name] of members) {
    const e = week[uid] ?? { name, sec: 0, sessions: 0 };
    week[uid] = { name, sec: e.sec + focusSec, sessions: e.sessions + 1 };
  }
  weekly[key] = week;
  // keep this week and last week only
  room.weekly = Object.fromEntries(Object.entries(weekly).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 2));
}

export async function setSchedule(roomId: string, schedule: RoomSchedule | null): Promise<RoomState | null> {
  const room = await getRoom(roomId);
  if (!room) return null;
  room.schedule = schedule;
  await saveRoom(room);
  return room;
}

export async function skipPhase(
  roomId: string,
  userId: string,
  userName: string,
  guard?: {
    expectedPhase?: Phase;
    expectedPhaseEndsAt?: number | null;
    expectedRunning?: boolean;
  }
): Promise<TimerState | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  if (guard) {
    if (guard.expectedPhase && room.timer.phase !== guard.expectedPhase) {
      return null;
    }
    if (guard.expectedRunning !== undefined && room.timer.running !== guard.expectedRunning) {
      return null;
    }
    if (guard.expectedPhaseEndsAt !== undefined && room.timer.phaseEndsAt !== guard.expectedPhaseEndsAt) {
      return null;
    }
  }

  // Determine next phase
  let nextPhase: Phase;
  let newCycleCount = room.timer.cycleCount;

  if (room.timer.phase === "focus") {
    newCycleCount++;
    // Check if it's time for a long break
    if (newCycleCount % room.settings.longBreakEvery === 0) {
      nextPhase = "long_break";
    } else {
      nextPhase = "break";
    }
  } else {
    // After any break, go back to focus
    nextPhase = "focus";
  }

  const actionTime = Date.now();

  // Always log activity
  const details = guard
    ? `${room.timer.phase === "focus" ? "Focus" : "Break"} finished`
    : `Skipped ${room.timer.phase} -> ${nextPhase}`;
  pushActivity(room, "timer_skip", userId, userName, details, actionTime);
  // A guarded skip is a phase that ran out on its own, so this counts real completed focus sessions
  if (guard && room.timer.phase === "focus") {
    track("focus_completed");
    const focusSec = room.settings.focusSec + (room.timer.addedSec ?? 0);
    const members = new Map(room.participants.map((p) => [p.uniqueId, p.name]));
    const minutes = Math.round(focusSec / 60);
    if (members.size > 0 && minutes > 0) track("focus_minutes", undefined, minutes * members.size);
    creditWeekly(room, members, focusSec);
  }


  const duration = getPhaseDuration(nextPhase, room.settings);
  room.timer.phase = nextPhase;
  room.timer.cycleCount = newCycleCount;
  room.timer.running = false;
  room.timer.phaseEndsAt = null;
  room.timer.remainingSecWhenPaused = duration;
  room.timer.addedSec = 0;
  room.timer.lastUpdatedAt = actionTime;

  // A phase that ran out (guarded auto-skip) rolls straight into the next one if enabled
  if (guard && room.settings.autoStart) {
    room.timer.running = true;
    room.timer.phaseEndsAt = Date.now() + duration * 1000;
  }

  await saveRoom(room);

  return room.timer;
}

// ============================================
// Participant Operations
// ============================================

export interface AddParticipantResult {
  success: boolean;
  error?: string;
  participants: Participant[];
  /** When this visit started: now for a new one, earlier when it continues */
  since?: number;
}

export interface AddParticipantOptions {
  /** Entries of the same person whose connections are gone (away, or a reload): take over their place without a join entry */
  replace?: string[];
  /** A new visit, shown as a join in the room's activity (false for another tab of someone already here) */
  announce: boolean;
}

export async function addParticipant(
  roomId: string,
  socketId: string,
  uniqueId: string,
  participantName: string,
  { replace = [], announce }: AddParticipantOptions
): Promise<AddParticipantResult> {
  const room = await getRoom(roomId);
  if (!room) return { success: false, error: "Room not found", participants: [] };

  // Check if this socket is already connected (reconnection)
  const existingSocket = room.participants.find(p => p.id === socketId);
  if (existingSocket) {
    return { success: true, participants: room.participants, since: existingSocket.since };
  }

  // Check if name is taken by a DIFFERENT user (different uniqueId).
  // "Anonymous" is the placeholder for people who haven't picked a name yet, so it can repeat.
  const nameTaken = participantName !== "Anonymous" && room.participants.find(
    p => p.name.toLowerCase() === participantName.toLowerCase() && p.uniqueId !== uniqueId
  );
  if (nameTaken) {
    return {
      success: false,
      error: "Name already taken in this room",
      participants: room.participants
    };
  }

  const replaced = new Set(replace);
  const previous = room.participants.find(p => replaced.has(p.id) && p.uniqueId === uniqueId);
  if (previous) {
    previous.id = socketId;
    previous.name = participantName;
    delete previous.away;
    // One place per connection: any other leftover entries of theirs go
    room.participants = room.participants.filter(p => p === previous || !replaced.has(p.id) || p.uniqueId !== uniqueId);
    await saveRoom(room);
    return { success: true, participants: room.participants, since: previous.since };
  }

  // Add the participant (same user can have multiple tabs; another tab continues their visit)
  const sameVisit = announce ? undefined : room.participants.find(p => p.uniqueId === uniqueId && p.since);
  const since = sameVisit?.since ?? Date.now();
  room.participants.push({
    id: socketId,
    uniqueId,
    name: participantName,
    since,
  });

  // Log activity ONLY if not anonymous
  if (announce && participantName && participantName !== "Anonymous") {
    pushActivity(room, "join", uniqueId, participantName);
  }
  await saveRoom(room);

  return { success: true, participants: room.participants, since };
}

export async function removeParticipant(
  roomId: string,
  participantId: string,
  retries = 3
): Promise<Participant[]> {
  for (let attempt = 0; attempt < retries; attempt++) {
    const room = await getRoom(roomId);
    if (!room) return [];

    const beforeCount = room.participants.length;
    room.participants = room.participants.filter((p) => p.id !== participantId);
    const afterCount = room.participants.length;

    if (beforeCount === afterCount) {
      return room.participants;
    }

    await saveRoom(room);

    // Verify the save worked by re-reading
    const verifyRoom = await getRoom(roomId);
    if (verifyRoom) {
      const stillExists = verifyRoom.participants.find(p => p.id === participantId);
      if (!stillExists) {
        return verifyRoom.participants;
      } else {
        log.store.warn("Race condition in removeParticipant, retrying", { participantId: participantId.slice(-6), attempt: attempt + 1 });
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
      }
    } else {
      return [];
    }
  }

  log.store.error("removeParticipant failed after retries", { participantId: participantId.slice(-6), retries });
  const finalRoom = await getRoom(roomId);
  return finalRoom?.participants || [];
}

export async function updateParticipantName(
  roomId: string,
  socketId: string,
  uniqueId: string,
  newName: string
): Promise<{ success: boolean; error?: string; participants: Participant[] }> {
  const room = await getRoom(roomId);
  if (!room) return { success: false, error: "Room not found", participants: [] };

  // Check if new name is taken by a DIFFERENT user
  const nameTaken = room.participants.find(
    p => p.name.toLowerCase() === newName.toLowerCase() && p.uniqueId !== uniqueId
  );
  if (nameTaken) {
    return {
      success: false,
      error: "Name already taken in this room",
      participants: room.participants
    };
  }

  // Update name for all connections of this user (same uniqueId)
  room.participants = room.participants.map(p =>
    p.uniqueId === uniqueId ? { ...p, name: newName } : p
  );

  // Also update the userName in userTodos
  if (room.userTodos[uniqueId]) {
    room.userTodos[uniqueId].userName = newName;
  }

  await saveRoom(room);
  return { success: true, participants: room.participants };
}

export async function updateSettings(
  roomId: string,
  settings: Partial<RoomSettings>
): Promise<RoomSettings | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  const actionTime = Date.now();

  const prevDuration = getPhaseDuration(room.timer.phase, room.settings);
  room.settings = { ...room.settings, ...settings };
  room.timer.lastUpdatedAt = actionTime;

  // If timer is paused and the current phase's length changed, restart it at the new length.
  // Other changes (e.g. break length during focus) leave the paused countdown alone.
  if (!room.timer.running) {
    const newDuration = getPhaseDuration(room.timer.phase, room.settings);
    if (newDuration !== prevDuration) {
      room.timer.remainingSecWhenPaused = newDuration;
      room.timer.addedSec = 0;
    }
  }

  await saveRoom(room);
  return room.settings;
}

// ============================================
// Chat Operations
// ============================================

export async function addMessage(
  roomId: string,
  message: ChatMessage
): Promise<ChatMessage | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  // Initialize messages array if it doesn't exist (for older rooms)
  if (!room.messages) {
    room.messages = [];
  }

  // Add message
  room.messages.push(message);

  // Trim to max messages
  if (room.messages.length > MAX_MESSAGES) {
    room.messages = room.messages.slice(-MAX_MESSAGES);
  }

  await saveRoom(room);
  return message;
}

// ============================================
// Todo Operations
// ============================================

const MAX_TODOS_PER_USER = 50;

export async function ensureUserTodos(
  roomId: string,
  userId: string,
  userName: string
): Promise<UserTodos | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  // Initialize userTodos if needed (for older rooms)
  if (!room.userTodos) {
    room.userTodos = {};
  }

  // Create user's todo list if it doesn't exist
  if (!room.userTodos[userId]) {
    room.userTodos[userId] = {
      userId,
      userName,
      todos: [],
      activeTodoId: null,
      isPublic: true, // Default to public
    };
    await saveRoom(room);
  } else {
    // Update userName in case it changed
    room.userTodos[userId].userName = userName;
    await saveRoom(room);
  }

  return room.userTodos[userId];
}

export async function addTodo(
  roomId: string,
  userId: string,
  userName: string,
  text: string
): Promise<Record<string, UserTodos> | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  // Initialize if needed
  if (!room.userTodos) {
    room.userTodos = {};
  }
  if (!room.userTodos[userId]) {
    room.userTodos[userId] = {
      userId,
      userName,
      todos: [],
      activeTodoId: null,
      isPublic: true,
    };
  }

  const userTodos = room.userTodos[userId];

  // Check limit
  if (userTodos.todos.length >= MAX_TODOS_PER_USER) {
    return null;
  }

  const newTodo: TodoItem = {
    id: `${userId}-${Date.now()}`,
    text: text.trim(),
    completed: false,
    createdAt: Date.now(),
  };

  userTodos.todos.push(newTodo);
  userTodos.userName = userName; // Keep name updated

  await saveRoom(room);
  return room.userTodos;
}

export async function updateTodo(
  roomId: string,
  userId: string,
  todoId: string,
  updates: { text?: string; completed?: boolean }
): Promise<Record<string, UserTodos> | null> {
  const room = await getRoom(roomId);
  if (!room || !room.userTodos?.[userId]) return null;

  const userTodos = room.userTodos[userId];
  const todo = userTodos.todos.find(t => t.id === todoId);

  if (!todo) return null;

  if (updates.text !== undefined) {
    todo.text = updates.text.trim();
  }
  if (updates.completed !== undefined) {
    todo.completed = updates.completed;
    // If the active todo is being marked as completed, clear the active todo
    if (updates.completed && userTodos.activeTodoId === todoId) {
      userTodos.activeTodoId = null;
    }
  }

  await saveRoom(room);
  return room.userTodos;
}

export async function deleteTodo(
  roomId: string,
  userId: string,
  todoId: string
): Promise<Record<string, UserTodos> | null> {
  const room = await getRoom(roomId);
  if (!room || !room.userTodos?.[userId]) return null;

  const userTodos = room.userTodos[userId];
  userTodos.todos = userTodos.todos.filter(t => t.id !== todoId);

  // Clear active if it was deleted
  if (userTodos.activeTodoId === todoId) {
    userTodos.activeTodoId = null;
  }

  await saveRoom(room);
  return room.userTodos;
}

export async function setActiveTodo(
  roomId: string,
  userId: string,
  todoId: string | null
): Promise<Record<string, UserTodos> | null> {
  const room = await getRoom(roomId);
  if (!room || !room.userTodos?.[userId]) return null;

  room.userTodos[userId].activeTodoId = todoId;

  await saveRoom(room);
  return room.userTodos;
}

export async function setTodoVisibility(
  roomId: string,
  userId: string,
  isPublic: boolean,
  userName?: string
): Promise<Record<string, UserTodos> | null> {
  const room = await getRoom(roomId);
  if (!room) return null;

  // Initialize userTodos if needed
  if (!room.userTodos) {
    room.userTodos = {};
  }

  // Initialize user's todos if they don't exist
  if (!room.userTodos[userId]) {
    room.userTodos[userId] = {
      userId,
      userName: userName || "Anonymous",
      todos: [],
      activeTodoId: null,
      isPublic: isPublic,
    };
  } else {
    room.userTodos[userId].isPublic = isPublic;
  }

  await saveRoom(room);
  return room.userTodos;
}

export async function reorderTodos(
  roomId: string,
  userId: string,
  todoIds: string[]
): Promise<Record<string, UserTodos> | null> {
  const room = await getRoom(roomId);
  if (!room || !room.userTodos?.[userId]) return null;

  const userTodos = room.userTodos[userId];
  const todosMap = new Map(userTodos.todos.map(t => [t.id, t]));

  // Reorder todos based on the provided order
  const reordered: typeof userTodos.todos = [];
  for (const id of todoIds) {
    const todo = todosMap.get(id);
    if (todo) {
      reordered.push(todo);
      todosMap.delete(id);
    }
  }

  // Append any remaining todos (in case some were missed)
  for (const todo of todosMap.values()) {
    reordered.push(todo);
  }

  userTodos.todos = reordered;
  await saveRoom(room);
  return room.userTodos;
}
// ============================================
// Suggestions (user feedback, kept without TTL)
// ============================================

const MAX_SUGGESTIONS = 1000;
const memorySuggestions: Suggestion[] = [];

export interface Suggestion {
  text: string;
  name?: string;
  roomId?: string;
  createdAt: number;
}

export async function addSuggestion(suggestion: Suggestion): Promise<void> {
  if (redis) {
    await redis.lpush("suggestions", JSON.stringify(suggestion));
    await redis.ltrim("suggestions", 0, MAX_SUGGESTIONS - 1);
  } else {
    memorySuggestions.unshift(suggestion);
    memorySuggestions.length = Math.min(memorySuggestions.length, MAX_SUGGESTIONS);
  }
}

export async function getSuggestions(): Promise<Suggestion[]> {
  if (redis) {
    const items = await redis.lrange("suggestions", 0, -1);
    return items.map((item) => JSON.parse(item) as Suggestion);
  }
  return memorySuggestions;
}
