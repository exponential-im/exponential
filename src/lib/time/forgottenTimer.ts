/**
 * Forgotten-timer flag (CONTEXT.md "Manual time"): a manual entry that runs
 * more than an hour past the person's last recorded activity that day was
 * probably a Timer nobody stopped. It is a flag on read, never a write — the
 * entry is left exactly as the person made it.
 */

export const FORGOTTEN_TIMER_GAP_MINUTES = 60;

/** Manual time: the Timer's legacy stamp and hand-made entries. */
export const MANUAL_SOURCES = new Set(["plugin", "manual"]);

export interface FlaggableEntry {
  id: string;
  source: string;
  startedAt: Date | string;
  endedAt: Date | string | null;
}

/**
 * Ids of the manual entries in one day's list that end more than
 * `FORGOTTEN_TIMER_GAP_MINUTES` after the latest end of any OTHER completed
 * entry that day. A day with a single entry has no reference point and
 * flags nothing.
 */
export function flagForgottenTimers(entries: FlaggableEntry[]): Set<string> {
  const flagged = new Set<string>();
  const completed = entries.filter((e) => e.endedAt !== null);
  if (completed.length < 2) return flagged;

  for (const entry of completed) {
    if (!MANUAL_SOURCES.has(entry.source)) continue;
    const end = new Date(entry.endedAt!).getTime();
    let lastOther = -Infinity;
    for (const other of completed) {
      if (other.id === entry.id) continue;
      lastOther = Math.max(lastOther, new Date(other.endedAt!).getTime());
    }
    if (end - lastOther > FORGOTTEN_TIMER_GAP_MINUTES * 60_000) flagged.add(entry.id);
  }
  return flagged;
}

/**
 * A quiet stretch this long inside a manual entry — no other entry of the
 * person's touching it — means the Timer was left running (overnight, say).
 */
export const FORGOTTEN_QUIET_MINUTES = 180;

export interface SpanEntry {
  id: string;
  actionId: string;
  source: string;
  startMs: number;
  endMs: number;
}

export interface ForgottenVerdict {
  /** The entry runs through a quiet stretch of at least FORGOTTEN_QUIET_MINUTES. */
  forgotten: boolean;
  /**
   * When a forgotten entry stops counting: the start of the person's first
   * entry on a DIFFERENT Action after it began ("the first switch" — decision
   * 2026-11-29). Null when it isn't forgotten, or nothing switched away.
   */
  cutoffMs: number | null;
}

/**
 * Judge one manual entry against the person's other entries (any source).
 * Pure; the entry itself is never edited — callers use the verdict to stop a
 * forgotten Timer from beating worklog time after the first switch, and to
 * count it only up to that point.
 */
export function judgeForgottenTimer(manual: SpanEntry, others: SpanEntry[]): ForgottenVerdict {
  const inside = others
    .filter((o) => o.id !== manual.id && o.startMs < manual.endMs && o.endMs > manual.startMs)
    .map((o) => ({ ...o, startMs: Math.max(o.startMs, manual.startMs), endMs: Math.min(o.endMs, manual.endMs) }))
    .sort((a, b) => a.startMs - b.startMs);

  const quietMs = FORGOTTEN_QUIET_MINUTES * 60_000;
  let cursor = manual.startMs;
  let forgotten = false;
  for (const o of inside) {
    if (o.startMs - cursor >= quietMs) forgotten = true;
    cursor = Math.max(cursor, o.endMs);
  }
  if (manual.endMs - cursor >= quietMs) forgotten = true;
  if (!forgotten) return { forgotten: false, cutoffMs: null };

  const switches = inside.filter((o) => o.actionId !== manual.actionId && o.source !== "agent-run");
  const cutoffMs = switches.length > 0 ? Math.min(...switches.map((o) => o.startMs)) : null;
  return { forgotten: true, cutoffMs };
}
