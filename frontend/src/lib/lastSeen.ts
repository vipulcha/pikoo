import { ActivityLog, Participant } from "./types";

export interface LastSeen {
  /** Most recent first */
  names: string[];
  /** When the most recent of them was last here (epoch ms) */
  at: number;
}

// Not people: placeholders and the server's own timer actions
const NOT_A_NAME = new Set(["anonymous", "timer", "system", ""]);

/**
 * Who else has been in this room and when they were last here, from its activity
 * list (joins, leaves, timer actions). Null if anyone else is listed in the room
 * (someone away too: their phone may just be locked while they focus), or nobody
 * else has been here. Your own visits never count: timer actions are recorded by
 * connection, so they're matched by name too.
 */
export function othersLastSeen(
  history: ActivityLog[] | undefined,
  participants: Participant[],
  myId: string,
  myName: string,
): LastSeen | null {
  if (participants.some((p) => p.uniqueId !== myId)) return null;
  const me = myName.trim().toLowerCase();
  const seen = new Map<string, { name: string; at: number }>();
  const note = (name: string, at: number) => {
    const key = name.trim().toLowerCase();
    if (NOT_A_NAME.has(key) || key === me) return;
    const had = seen.get(key);
    if (!had || at > had.at) seen.set(key, { name: name.trim(), at });
  };
  for (const h of history ?? []) {
    if (h.userId === myId || h.userId === "system") continue;
    note(h.userName, h.timestamp);
  }

  const list = [...seen.values()].sort((a, b) => b.at - a.at);
  if (!list.length) return null;
  return { names: list.map((s) => s.name), at: list[0].at };
}

/** "Andi was here", "Andi and Sam were here", "Andi and 2 others were here" */
export function whoWasHere({ names }: LastSeen): string {
  if (names.length === 1) return `${names[0]} was here`;
  if (names.length === 2) return `${names[0]} and ${names[1]} were here`;
  return `${names[0]} and ${names.length - 1} others were here`;
}

/** "a moment ago", "5 min ago", "1 hour ago", "yesterday", "3 days ago" */
export function timeAgo(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "a moment ago";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}
