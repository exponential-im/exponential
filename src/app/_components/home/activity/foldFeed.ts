import type { FeedRowEvent } from './activityRow';

/**
 * One entry of a folded feed: the row to show, and the other rows about the
 * same thing by the same person that are tucked under it.
 */
export interface FeedThread {
  /** The row that stands for the thread. */
  lead: FeedRowEvent;
  /** The thread's other rows, newest first. Empty for a row on its own. */
  earlier: FeedRowEvent[];
}

/** Rows that say the work landed; one of these leads its thread. */
const OUTCOME_KINDS = new Set(['shipped', 'completed', 'milestone']);

/** Who a row is shown as, for telling two people's work on one thing apart. */
function whoKey(event: FeedRowEvent, groupAgents: boolean): string {
  const asOwner = groupAgents && event.via?.kind === 'agent' && event.person;
  const who = asOwner ? event.person : (event.actor ?? event.person);
  return who?.id ?? event.github?.author ?? 'unknown';
}

/**
 * Fold a run of rows (one day's, newest first) so a burst about one thing —
 * four pushes and an "opened" on one branch, three edits to one ticket — reads
 * as a single entry. Rows fold when they share a `subjectKey` and are shown
 * as the same person. The thread sits where its newest row was; its lead is
 * the row that says the work landed, if there is one, otherwise the newest.
 */
export function foldFeed(
  events: FeedRowEvent[],
  options: { groupAgents?: boolean } = {},
): FeedThread[] {
  const groupAgents = options.groupAgents ?? false;
  const threads: FeedThread[] = [];
  const byKey = new Map<string, FeedRowEvent[]>();

  for (const event of events) {
    if (!event.subjectKey) {
      threads.push({ lead: event, earlier: [] });
      continue;
    }
    const key = `${event.subjectKey}|${whoKey(event, groupAgents)}`;
    const rows = byKey.get(key);
    if (rows) {
      rows.push(event);
      continue;
    }
    const fresh = [event];
    byKey.set(key, fresh);
    // Placeholder at the newest row's position; filled in below.
    threads.push({ lead: event, earlier: fresh });
  }

  return threads.map((thread) => {
    if (thread.earlier.length === 0) return thread;
    const rows = thread.earlier;
    const lead =
      rows.find((row) => OUTCOME_KINDS.has(row.hint.iconKind)) ?? rows[0]!;
    return { lead, earlier: rows.filter((row) => row !== lead) };
  });
}
