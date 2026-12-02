import { addDays, startOfDay } from "date-fns";

/**
 * Local-midnight day boundaries for `timeEntry.rangeReport`: the start of each
 * day from `first` to `last` (inclusive) plus the start of the day after, so
 * day i is `[b[i], b[i+1])`. Built with date-fns in the browser's timezone, so
 * a DST day keeps its real 23 or 25 hours.
 */
export function rangeBoundaries(first: Date, last: Date): Date[] {
  const out: Date[] = [];
  const end = startOfDay(addDays(last, 1));
  for (let d = startOfDay(first); d < end; d = addDays(d, 1)) out.push(d);
  out.push(end);
  return out;
}

/** Minutes as `9h 55m` / `45m` / `0m`. */
export function formatMinutes(totalMins: number): string {
  const mins = Math.round(totalMins);
  if (mins <= 0) return "0m";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}
