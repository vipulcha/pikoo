// ============================================
// Pikoo - Shared Types
// ============================================

export type Phase = "focus" | "break" | "long_break";
export type RoomMode = "collab" | "host";

export interface RoomSettings {
  focusSec: number;       // default 1500 (25m)
  breakSec: number;       // default 300 (5m)
  longBreakSec: number;   // default 900 (15m)
  longBreakEvery: number; // default 4 (after 4 focus cycles)
  mode: RoomMode;         // collab: anyone can control; host: only host
  autoStart?: boolean;    // start the next phase automatically when one ends (missing on older rooms)
}

export interface TimerState {
  running: boolean;
  phase: Phase;
  phaseEndsAt: number | null;        // epoch_ms when running
  remainingSecWhenPaused: number;    // seconds remaining when paused
  cycleCount: number;                // completed focus cycles
  lastUpdatedAt: number;             // epoch_ms of last state change (for conflict resolution)
  addedSec?: number;                 // time added to the current phase with +5/+10/custom
}

export interface Participant {
  id: string;                        // socket id (unique per connection)
  uniqueId: string;                  // persistent user id (same across tabs)
  name: string;                      // display name
  since?: number;                    // when this visit started (epoch ms; missing on entries from before it was kept)
  away?: number;                     // their connection dropped at this time and they haven't come back yet (epoch ms)
}

export interface ChatMessage {
  id: string;                        // unique message id
  senderId: string;                  // socket id of sender
  senderUniqueId?: string;           // persistent user id of sender (missing on older messages)
  senderName: string;                // display name of sender
  text: string;                      // message content
  timestamp: number;                 // epoch ms
}

export interface TodoItem {
  id: string;                        // unique todo id
  text: string;                      // todo content
  completed: boolean;                // is it done?
  createdAt: number;                 // when created
}

export interface UserTodos {
  userId: string;                  // unique user id (uniqueId from participant)
  userName: string;                  // display name
  todos: TodoItem[];                 // their todo list
  activeTodoId: string | null;       // which todo they're working on
  isPublic: boolean;                 // share with others?
}

export type ActivityType = "timer_start" | "timer_pause" | "timer_reset" | "timer_skip" | "timer_add_time" | "join" | "leave";

export interface ActivityLog {
  id: string;
  type: ActivityType;
  userId: string;
  userName: string;
  timestamp: number;
  details?: string;
}

export type ScheduleRepeat = "none" | "daily" | "weekdays" | "weekly";

// A recurring (or one-off) session time for the room, shown in the room and
// exported to calendars. Times are epoch ms; tz is the creator's IANA zone,
// used for weekday rules and for the link preview text.
export interface RoomSchedule {
  startsAt: number;
  repeat: ScheduleRepeat;
  durationMin: number;
  tz: string;
}

// Focus time per member for one ISO week ("2026-W46"), keyed by uniqueId
export interface WeeklyEntry {
  name: string;
  sec: number;
  sessions: number;
}

export interface RoomState {
  id: string;
  settings: RoomSettings;
  timer: TimerState;
  hostId: string | null;             // uniqueId of the room creator (controls the timer in "host" mode)
  createdAt: number;
  participants: Participant[];       // participants with names
  messages: ChatMessage[];           // chat messages (max 100)
  userTodos: Record<string, UserTodos>; // todos by uniqueId
  history: ActivityLog[];            // activity history (max 50)
  userSecrets?: Record<string, string>; // sha256 of each user's secret, binds a uniqueId to one browser (never sent to clients)
  schedule?: RoomSchedule | null;     // next/recurring session time
  weekly?: Record<string, Record<string, WeeklyEntry>>; // study-group leaderboard, last 2 ISO weeks
  devLive?: { since: number } | null; // work-with-dev room only: set while the developer is live
  devBlocked?: string[];              // work-with-dev room only: people the developer removed (never sent to clients)
}

// Default settings
export const DEFAULT_SETTINGS: RoomSettings = {
  focusSec: 1500,       // 25 minutes
  breakSec: 300,        // 5 minutes
  longBreakSec: 900,    // 15 minutes
  longBreakEvery: 4,
  mode: "collab",
  autoStart: false,
};

// Get initial timer state for a phase
export function getInitialTimerState(settings: RoomSettings): TimerState {
  return {
    running: false,
    phase: "focus",
    phaseEndsAt: null,
    remainingSecWhenPaused: settings.focusSec,
    cycleCount: 0,
    lastUpdatedAt: Date.now(),
  };
}

// Get duration for a phase
export function getPhaseDuration(phase: Phase, settings: RoomSettings): number {
  switch (phase) {
    case "focus":
      return settings.focusSec;
    case "break":
      return settings.breakSec;
    case "long_break":
      return settings.longBreakSec;
  }
}

// Socket Events
export const SOCKET_EVENTS = {
  // Client -> Server
  JOIN_ROOM: "join_room",
  LEAVE_ROOM: "leave_room",
  UPDATE_NAME: "update_name",
  TIMER_START: "timer_start",
  TIMER_PAUSE: "timer_pause",
  TIMER_RESET: "timer_reset",
  TIMER_SKIP: "timer_skip",
  TIMER_ADD_TIME: "timer_add_time",
  SPECTATE_ROOM: "spectate_room",
  UPDATE_SCHEDULE: "update_schedule",   // view-only connection (stream overlay / Notion embed)
  UPDATE_SETTINGS: "update_settings",
  SEND_MESSAGE: "send_message",

  // Todo events (Client -> Server)
  TODO_ADD: "todo_add",
  TODO_UPDATE: "todo_update",
  TODO_DELETE: "todo_delete",
  TODO_REORDER: "todo_reorder",
  TODO_SET_ACTIVE: "todo_set_active",
  TODO_SET_VISIBILITY: "todo_set_visibility",

  // Work-with-dev room, developer only (Client -> Server)
  DEV_GO_LIVE: "dev_go_live",
  DEV_END_LIVE: "dev_end_live",
  DEV_DELETE_MESSAGE: "dev_delete_message",
  DEV_REMOVE_PERSON: "dev_remove_person",

  // Server -> Client
  ROOM_STATE: "room_state",
  TIMER_UPDATE: "timer_update",
  PARTICIPANTS_UPDATE: "participants_update",
  NEW_MESSAGE: "new_message",
  TODOS_UPDATE: "todos_update",
  ERROR: "error",
} as const;

