/**
 * Bug flow for the Metrics page: does a team keep up with its bugs?
 *
 * Pure computation over BUG ticket rows and their `WorkspaceActivityEvent`
 * status moves, in the manner of `deliveryFlow.ts` (whose week buckets and
 * event reading it reuses) and under the same ADR-0047 rule: computed live,
 * nothing stored, one implementation for every surface.
 *
 * Two words are kept apart on purpose:
 *  - **closed**: the bug is no longer open. DONE, DEPLOYED or ARCHIVED.
 *  - **fixed**: the bug was resolved. DONE or DEPLOYED only. An archived bug
 *    was closed without a fix.
 */

import {
  DAY,
  flowWindowStart,
  startOfUtcDay,
  weeklyCompleted,
  type StatusMove,
} from "~/server/services/deliveryFlow";

/** A bug in any of these is not open. */
export const CLOSED_BUG_STATUSES: ReadonlySet<string> = new Set([
  "DONE",
  "DEPLOYED",
  "ARCHIVED",
]);

export interface BugFlowBug {
  id: string;
  status: string;
  createdAt: Date;
  completedAt: Date | null;
  updatedAt: Date;
  /** Ids of the labels (tags) on the bug. Only the label filter reads them. */
  labelIds?: string[];
}

/** A label the section is narrowed to. A label has no "added on" date, only its creation. */
export interface BugFlowLabel {
  id: string;
  name: string;
  createdAt: Date;
}

/** The bugs that carry `labelId`, or every bug when no label is picked. */
export function bugsWithLabel<T extends { labelIds?: string[] }>(
  bugs: T[],
  labelId: string | null | undefined,
): T[] {
  if (!labelId) return bugs;
  return bugs.filter((b) => b.labelIds?.includes(labelId) ?? false);
}

/**
 * True when the week starts before the label existed. No bug could carry the
 * label for all of such a week, so a low count there is the label's late
 * start, not fewer bugs. The week the label was created in is marked too.
 */
export function isBeforeLabel(weekStart: Date, label: Pick<BugFlowLabel, "createdAt"> | null | undefined): boolean {
  return !!label && weekStart.getTime() < label.createdAt.getTime();
}

export function isOpenBug(bug: { status: string }): boolean {
  return !CLOSED_BUG_STATUSES.has(bug.status);
}

/**
 * When each bug was closed according to the event log: its first move into a
 * closed status after its last reopen. A move between closed statuses (DONE,
 * then ARCHIVED) keeps the earlier time; a move back to any open status
 * clears it, so only the close that still stands is kept. Events must be
 * oldest first.
 */
export function closedAtFromEvents(moves: StatusMove[]): Map<string, Date> {
  const closed = new Map<string, Date>();
  for (const m of moves) {
    if (CLOSED_BUG_STATUSES.has(m.to)) {
      if (!closed.has(m.ticketId)) closed.set(m.ticketId, m.at);
    } else {
      closed.delete(m.ticketId);
    }
  }
  return closed;
}

export interface BugClose {
  at: Date;
  /** False when no status event dates the close and a column stood in. */
  byEvent: boolean;
}

/**
 * The close of every bug that is closed now. The ticket's current status
 * decides whether it is closed; the event log only dates it. With no usable
 * event the date is `completedAt`, else the last save — the fallback chain
 * Delivery flow uses.
 */
export function bugCloses(bugs: BugFlowBug[], moves: StatusMove[]): Map<string, BugClose> {
  const byEvent = closedAtFromEvents(moves);
  const closes = new Map<string, BugClose>();
  for (const bug of bugs) {
    if (isOpenBug(bug)) continue;
    const at = byEvent.get(bug.id);
    closes.set(
      bug.id,
      at ? { at, byEvent: true } : { at: bug.completedAt ?? bug.updatedAt, byEvent: false },
    );
  }
  return closes;
}

export interface BugFlowWeek {
  weekStart: Date;
  /** Bugs created in the week. */
  opened: number;
  /** Bugs whose standing close falls in the week. */
  closed: number;
  /** True for the last week: it ends at the end of today, so it can still grow. */
  partial: boolean;
  /** True when the section is narrowed to a label and the week starts before it was created. */
  beforeLabel: boolean;
}

export interface BugFlowResult {
  weeks: number;
  /** Every bug in scope, open or closed, of any age. Zero means "no bugs". */
  totalBugs: number;
  /** Bugs not DONE, DEPLOYED or ARCHIVED right now. */
  openNow: number;
  /** Oldest first, one entry per 7 days, the last ending at the end of today (UTC). */
  weekly: BugFlowWeek[];
  openedInWindow: number;
  closedInWindow: number;
  /** Of `closedInWindow`, how many were dated without a status event. */
  closedByFallback: number;
  /** The label the section is narrowed to, or null for all bugs. */
  label: BugFlowLabel | null;
}

/**
 * Open bugs now, and bugs opened against bugs closed per week over the
 * trailing `weeks` weeks (the same windows as Delivery flow).
 *
 * Opened is the creation date. A reopened bug is open again and its earlier
 * close is forgotten, so each bug is counted as closed at most once.
 *
 * With a `label`, only the bugs that carry it count, and the weeks that start
 * before the label was created are marked `beforeLabel`.
 */
export function computeBugFlow(
  allBugs: BugFlowBug[],
  moves: StatusMove[],
  now: Date,
  weeks = 12,
  label: BugFlowLabel | null = null,
): BugFlowResult {
  const bugs = bugsWithLabel(allBugs, label?.id);
  const windowStart = flowWindowStart(now, weeks).getTime();
  const endOfToday = startOfUtcDay(now) + DAY;
  const inWindow = (d: Date) => d.getTime() >= windowStart && d.getTime() < endOfToday;

  const closes = [...bugCloses(bugs, moves).values()].filter((c) => inWindow(c.at));
  const openedAt = bugs.map((b) => b.createdAt).filter(inWindow);

  const opened = weeklyCompleted(openedAt, now, weeks);
  const closed = weeklyCompleted(
    closes.map((c) => c.at),
    now,
    weeks,
  );

  return {
    weeks,
    totalBugs: bugs.length,
    openNow: bugs.filter(isOpenBug).length,
    weekly: opened.map((w, i) => ({
      weekStart: w.weekStart,
      opened: w.count,
      closed: closed[i]?.count ?? 0,
      partial: i === opened.length - 1,
      beforeLabel: isBeforeLabel(w.weekStart, label),
    })),
    openedInWindow: openedAt.length,
    closedInWindow: closes.length,
    closedByFallback: closes.filter((c) => !c.byEvent).length,
    label,
  };
}
