import {
  addDays,
  endOfMonth,
  format,
  isValid,
  parse,
  startOfDay,
  startOfMonth,
  startOfWeek,
  subMonths,
  subWeeks,
} from "date-fns";

/**
 * Date ranges for Workspace Time (`/w/<slug>/time`). Weeks start on Monday,
 * as on `/time`. A range is `[start, end)`: `end` is the start of the day
 * after the last one shown.
 */

export type WorkspaceTimeRangeKey = "this-week" | "last-week" | "this-month" | "last-month";

export const WORKSPACE_TIME_RANGES: ReadonlyArray<{ key: WorkspaceTimeRangeKey; label: string }> = [
  { key: "this-week", label: "This week" },
  { key: "last-week", label: "Last week" },
  { key: "this-month", label: "This month" },
  { key: "last-month", label: "Last month" },
];

export interface WorkspaceTimeRange {
  start: Date;
  /** Exclusive: the start of the day after the range. */
  end: Date;
}

export function workspaceTimeRange(key: WorkspaceTimeRangeKey, now: Date): WorkspaceTimeRange {
  const thisWeek = startOfWeek(now, { weekStartsOn: 1 });
  switch (key) {
    case "this-week":
      return { start: thisWeek, end: addDays(thisWeek, 7) };
    case "last-week": {
      const start = subWeeks(thisWeek, 1);
      return { start, end: thisWeek };
    }
    case "this-month": {
      const start = startOfMonth(now);
      return { start, end: addDays(startOfDay(endOfMonth(now)), 1) };
    }
    case "last-month": {
      const start = startOfMonth(subMonths(now, 1));
      return { start, end: startOfMonth(now) };
    }
  }
}

/** "Nov 30 – Dec 6": the first and last day shown. */
export function workspaceTimeRangeLabel(range: WorkspaceTimeRange): string {
  const last = addDays(range.end, -1);
  return `${format(range.start, "MMM d")} – ${format(last, "MMM d")}`;
}

const PARAM_FORMAT = "yyyy-MM-dd";

/**
 * A person's page on Workspace Time: `/w/<slug>/time/<handle or id>`, opened
 * on the range the overview was showing (`from`/`to` are the first and last
 * day, inclusive, as the date picker shows them).
 */
export function workspaceTimePersonHref(
  workspaceSlug: string,
  person: { userId: string; handle: string | null },
  range?: WorkspaceTimeRange,
): string {
  const base = `/w/${workspaceSlug}/time/${encodeURIComponent(person.handle ?? person.userId)}`;
  if (!range) return base;
  const from = format(range.start, PARAM_FORMAT);
  const to = format(addDays(range.end, -1), PARAM_FORMAT);
  return `${base}?from=${from}&to=${to}`;
}

/**
 * The `from`/`to` query of a person's page as the date picker's range, or
 * null when either is missing, malformed, or out of order.
 */
export function parseWorkspaceTimeRangeParams(
  from: string | null | undefined,
  to: string | null | undefined,
): [Date, Date] | null {
  if (!from || !to) return null;
  const start = parse(from, PARAM_FORMAT, new Date());
  const end = parse(to, PARAM_FORMAT, new Date());
  if (!isValid(start) || !isValid(end) || end < start) return null;
  return [startOfDay(start), startOfDay(end)];
}
