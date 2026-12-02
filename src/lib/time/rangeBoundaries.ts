import { fromZonedTime } from "date-fns-tz";

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for an IANA zone this runtime knows, e.g. "Europe/Berlin". */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Day boundaries for `timeEntry.rangeReport`: local midnight in `timeZone` for
 * every day from `from` to `to` (inclusive, `yyyy-MM-dd`), plus the midnight
 * after `to`, so day i is `[b[i], b[i+1])`. A DST day keeps its real 23 or 25
 * hours. The client sends two dates and a zone rather than the boundaries
 * themselves, so a year's range stays a short GET URL.
 */
export function zonedDayBoundaries(from: string, to: string, timeZone: string): Date[] {
  const a = DAY.exec(from);
  const b = DAY.exec(to);
  if (!a || !b) throw new Error("Dates must be yyyy-MM-dd");
  const end = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]) + 1);
  const out: Date[] = [];
  for (let t = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3])); t <= end; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(fromZonedTime(`${day}T00:00:00`, timeZone));
  }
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
