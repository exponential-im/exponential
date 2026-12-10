/**
 * What a Project's Status card shows, derived from its Actions and its
 * activity log. Pure and model-free on purpose: "what was done" and "what is
 * next" are counted, never written by a model, so they are always current
 * and always right.
 */

import { isSameDay, startOfDay } from "date-fns";

type DateLike = Date | string;

export interface StatusAction {
  id: string;
  status: string;
  dueDate?: DateLike | null;
  completedAt?: DateLike | null;
}

export interface StatusActivityRow {
  actionId?: string | null;
  type: string;
  toValue?: string | null;
  changedAt: DateLike;
}

export interface DoneItem<A extends StatusAction, R extends StatusActivityRow> {
  action: A;
  completedAt: Date;
  /** The log row that completed the Action, when the log still has it. */
  completion: R | null;
  /** The Action's other log rows on the same day, newest first. */
  otherUpdates: R[];
}

export interface DoneGroup<A extends StatusAction, R extends StatusActivityRow> {
  /** Start of the day the group covers. */
  day: Date;
  isToday: boolean;
  items: DoneItem<A, R>[];
}

/** Values a status change takes when it completes an Action. */
const COMPLETING_VALUES = new Set(["DONE", "COMPLETED"]);

function isCompletionRow(row: StatusActivityRow): boolean {
  return row.type === "STATUS_CHANGED" && !!row.toValue && COMPLETING_VALUES.has(row.toValue);
}

/**
 * The Actions completed today, newest first. When nothing was completed
 * today, the most recent day that has completed Actions, so the card still
 * says what was last done. Null when the Project has no completed Action.
 */
export function latestDoneGroup<A extends StatusAction, R extends StatusActivityRow>(
  actions: readonly A[],
  activity: readonly R[],
  now: Date,
): DoneGroup<A, R> | null {
  const completed = actions
    .filter((a) => a.status === "COMPLETED" && a.completedAt)
    .map((action) => ({ action, completedAt: new Date(action.completedAt!) }))
    .sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime());

  const latest = completed[0];
  if (!latest) return null;
  const day = startOfDay(latest.completedAt);

  const items = completed
    .filter((c) => isSameDay(c.completedAt, day))
    .map(({ action, completedAt }) => {
      const sameDayRows = activity
        .filter((row) => row.actionId === action.id && isSameDay(new Date(row.changedAt), day))
        .sort((a, b) => new Date(b.changedAt).getTime() - new Date(a.changedAt).getTime());
      const completion = sameDayRows.find(isCompletionRow) ?? null;
      return {
        action,
        completedAt,
        completion,
        otherUpdates: sameDayRows.filter((row) => row !== completion),
      };
    });

  return { day, isToday: isSameDay(day, now), items };
}

/**
 * The Project's open Actions in the order to do them: overdue first, then
 * dated (soonest first), then undated in the order given.
 */
export function orderNextActions<A extends StatusAction>(actions: readonly A[]): A[] {
  const open = actions.filter((a) => a.status === "ACTIVE");
  const dated = open
    .filter((a) => a.dueDate)
    .sort((a, b) => new Date(a.dueDate!).getTime() - new Date(b.dueDate!).getTime());
  const undated = open.filter((a) => !a.dueDate);
  return [...dated, ...undated];
}

/**
 * Progress of a Project as a whole percentage: completed Actions over the
 * Actions that still count (cancelled, deleted and draft ones do not). The
 * stored `progress` field is manual and usually stale, so it is used only
 * when the Project has no Actions to count.
 */
export function projectProgressPct(
  actions: readonly Pick<StatusAction, "status">[],
  storedProgress: number | null | undefined,
): number {
  const counted = actions.filter((a) => a.status === "ACTIVE" || a.status === "COMPLETED");
  if (counted.length === 0) {
    return Math.max(0, Math.min(100, Math.round(storedProgress ?? 0)));
  }
  const done = counted.filter((a) => a.status === "COMPLETED").length;
  return Math.round((done / counted.length) * 100);
}
