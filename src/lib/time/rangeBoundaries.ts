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
  const start = utcDay(from);
  const end = utcDay(to) + 86_400_000;
  const out: Date[] = [];
  for (let t = start; t <= end; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(fromZonedTime(`${day}T00:00:00`, timeZone));
  }
  return out;
}

/** Midnight UTC of a `yyyy-MM-dd` day, or null for a malformed or impossible date (2026-02-30). */
function parseDay(date: string): number | null {
  const m = DAY.exec(date);
  if (!m) return null;
  const [y, mo, day] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  // Not Date.UTC: it reads years 0–99 as 1900–1999.
  const d = new Date(0);
  d.setUTCFullYear(y, mo, day);
  // setUTCFullYear rolls an impossible date over (Feb 30 → Mar 2); refuse it.
  if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mo || d.getUTCDate() !== day) return null;
  return d.getTime();
}

/** True for a real calendar day written `yyyy-MM-dd`. */
export function isValidDay(date: string): boolean {
  return parseDay(date) !== null;
}

function utcDay(date: string): number {
  const t = parseDay(date);
  if (t === null) throw new Error("Dates must be real days written yyyy-MM-dd");
  return t;
}

/**
 * Days from `from` to `to`, both included, without building anything: the
 * router checks it before `zonedDayBoundaries`, so a huge span is refused
 * before any work is done.
 */
export function rangeDayCount(from: string, to: string): number {
  return Math.round((utcDay(to) - utcDay(from)) / 86_400_000) + 1;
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
