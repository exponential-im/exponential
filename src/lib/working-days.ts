/**
 * Working-day arithmetic: Monday to Friday, in UTC, with no holiday calendar.
 * Used for the response window on a Decision's required approvers (ADR-0090).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function isWeekend(date: Date): boolean {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
}

/**
 * The moment `days` working days after `start`.
 *
 * A start on a working day keeps its time of day: Friday 15:00 plus two
 * working days is Tuesday 15:00. A start on a weekend counts from the first
 * moment of the next Monday, so the full number of working days still passes:
 * Saturday plus two working days is Wednesday 00:00.
 */
export function addWorkingDays(start: Date, days: number): Date {
  let cursor = new Date(start.getTime());
  if (isWeekend(cursor)) {
    while (isWeekend(cursor)) cursor = new Date(cursor.getTime() + DAY_MS);
    cursor.setUTCHours(0, 0, 0, 0);
  }
  let remaining = Math.max(0, Math.floor(days));
  while (remaining > 0) {
    cursor = new Date(cursor.getTime() + DAY_MS);
    if (!isWeekend(cursor)) remaining -= 1;
  }
  return cursor;
}
