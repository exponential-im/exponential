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

/** Statuses that mean the bug was fixed. ARCHIVED closes a bug without a fix. */
export const FIXED_BUG_STATUSES: ReadonlySet<string> = new Set(["DONE", "DEPLOYED"]);

/** Fewer bugs opened in a week than this and its 7-day share is too noisy to show. */
export const MIN_FIX_COHORT = 3;

/** How long a bug has to be fixed for it to count in the 7-day share. */
export const FIX_WINDOW_MS = 7 * DAY;

/**
 * Each bug's status over time, as `[at, status]` steps, oldest first. A bug
 * starts open at its creation (the status before its first event is treated
 * as open). The event log gives the steps; when the last step disagrees with
 * the bug's current status (an event is missing), a final step moves it to
 * the current status at `completedAt` (for a fix) or the last save, never
 * before the last event. So the timeline always ends at today's status.
 */
export type StatusTimeline = Array<{ at: number; status: string }>;

export function statusTimelines(
  bugs: BugFlowBug[],
  moves: StatusMove[],
): Map<string, StatusTimeline> {
  const byBug = new Map<string, StatusTimeline>();
  for (const m of moves) {
    const steps = byBug.get(m.ticketId) ?? [];
    steps.push({ at: m.at.getTime(), status: m.to });
    byBug.set(m.ticketId, steps);
  }
  const out = new Map<string, StatusTimeline>();
  for (const bug of bugs) {
    const steps = (byBug.get(bug.id) ?? []).slice().sort((a, b) => a.at - b.at);
    const last = steps[steps.length - 1];
    const lastStatus = last?.status;
    const sameSide =
      lastStatus !== undefined &&
      (lastStatus === bug.status ||
        (isOpenBug({ status: lastStatus }) && isOpenBug(bug)));
    if (!sameSide && !(lastStatus === undefined && isOpenBug(bug))) {
      const fallback = (
        FIXED_BUG_STATUSES.has(bug.status) ? (bug.completedAt ?? bug.updatedAt) : bug.updatedAt
      ).getTime();
      steps.push({ at: Math.max(fallback, last?.at ?? fallback), status: bug.status });
    }
    out.set(bug.id, steps);
  }
  return out;
}

/** The bug's status at `t`, or `null` when it did not exist yet. Open before any step. */
export function statusAt(bug: BugFlowBug, timeline: StatusTimeline, t: number): string | null {
  if (bug.createdAt.getTime() > t) return null;
  let status = "BACKLOG";
  for (const step of timeline) {
    if (step.at > t) break;
    status = step.status;
  }
  return status;
}

export interface FixCohortWeek {
  weekStart: Date;
  /** Bugs created in the week. */
  opened: number;
  /** Of those, how many were Done or Deployed 7 days after they were created. */
  fixedWithin7Days: number;
  /** `fixedWithin7Days / opened`, or null when fewer than `MIN_FIX_COHORT` bugs were opened. */
  share: number | null;
  /** True when the section is narrowed to a label and the week starts before it was created. */
  beforeLabel: boolean;
}

export interface BugBacklogResult {
  /** Open bugs at the end of each week, oldest first; the last value is `openNow`. */
  openAtWeekEnd: Array<{ weekStart: Date; open: number; beforeLabel: boolean }>;
  /**
   * `openNow` minus the open bugs at the end of the week 4 weeks back, or null
   * when the window is too short to hold that week.
   */
  changeVs4WeeksAgo: number | null;
  /** Weeks old enough that every bug in them has had 7 days, oldest first. */
  fixCohorts: FixCohortWeek[];
  /** How many of the newest weeks are left out of `fixCohorts` because they are too young. */
  youngWeeks: number;
}

/**
 * The backlog line and the 7-day fix share, over the same trailing weekly
 * windows as `computeBugFlow`.
 *
 * - **Open at week end**: bugs created by the end of the week whose status at
 *   that moment was not Done, Deployed or Archived. The last week ends at the
 *   end of today, and the timeline ends at today's status, so its value is
 *   the headline `openNow`.
 * - **Fixed within 7 days**: of the bugs created in a week, how many were Done
 *   or Deployed exactly 7 days after they were created. Every bug opened in
 *   the week counts, fixed or not. An archived bug is not fixed; a bug fixed
 *   and reopened before day 7 is not fixed. A week is left out until 7 days
 *   have passed since its end, so its share no longer moves.
 */
export function computeBugBacklog(
  bugs: BugFlowBug[],
  moves: StatusMove[],
  now: Date,
  weeks = 12,
  label: Pick<BugFlowLabel, "createdAt"> | null = null,
): BugBacklogResult {
  const timelines = statusTimelines(bugs, moves);
  const endOfToday = startOfUtcDay(now) + DAY;
  const nowMs = now.getTime();

  const openAtWeekEnd: BugBacklogResult["openAtWeekEnd"] = [];
  const fixCohorts: FixCohortWeek[] = [];
  let youngWeeks = 0;

  for (let i = weeks - 1; i >= 0; i--) {
    const from = endOfToday - (i + 1) * 7 * DAY;
    const to = from + 7 * DAY;
    // The last week's end is in the future; its value is "now".
    const at = Math.min(to - 1, nowMs);

    let open = 0;
    for (const bug of bugs) {
      const s = statusAt(bug, timelines.get(bug.id) ?? [], at);
      if (s !== null && !CLOSED_BUG_STATUSES.has(s)) open++;
    }
    openAtWeekEnd.push({ weekStart: new Date(from), open, beforeLabel: isBeforeLabel(new Date(from), label) });

    if (to + FIX_WINDOW_MS > nowMs) {
      youngWeeks++;
      continue;
    }
    const cohort = bugs.filter((b) => b.createdAt.getTime() >= from && b.createdAt.getTime() < to);
    const fixed = cohort.filter((b) => {
      const s = statusAt(b, timelines.get(b.id) ?? [], b.createdAt.getTime() + FIX_WINDOW_MS);
      return s !== null && FIXED_BUG_STATUSES.has(s);
    }).length;
    fixCohorts.push({
      weekStart: new Date(from),
      opened: cohort.length,
      fixedWithin7Days: fixed,
      share: cohort.length >= MIN_FIX_COHORT ? fixed / cohort.length : null,
      beforeLabel: isBeforeLabel(new Date(from), label),
    });
  }

  const last = openAtWeekEnd[openAtWeekEnd.length - 1]?.open ?? 0;
  const back = openAtWeekEnd[openAtWeekEnd.length - 5]?.open;
  return {
    openAtWeekEnd,
    changeVs4WeeksAgo: back === undefined ? null : last - back,
    fixCohorts,
    youngWeeks,
  };
}

/** What the Metrics page's Bug flow section reads: the flow plus the backlog. */
export type BugFlowReport = BugFlowResult & { backlog: BugBacklogResult };
