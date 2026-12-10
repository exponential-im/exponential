/** Format a duration in hours as a compact, sensible unit. */
export function formatHours(hours: number): { value: string; unit: string } {
  if (hours < 1)
    return { value: String(Math.max(1, Math.round(hours * 60))), unit: 'min' };
  if (hours < 48) return { value: String(Math.round(hours)), unit: 'h' };
  return { value: (hours / 24).toFixed(1), unit: 'd' };
}

/** Format a duration in minutes as `2h 5m` / `45m` / `3h`. */
export function formatMinutes(totalMins: number): string {
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

interface CycleRowTiming {
  status: string;
  endDate: Date | string | null;
}

/**
 * The trend rows up to the last finished cycle. The series stops at the
 * first cycle still running — ACTIVE, or ending after `now` — because its
 * numbers are partial and every line drops toward zero there; the cycles
 * after it (planned ones) go too. Undated, non-active cycles (imported
 * history) count as finished.
 */
export function finishedCycles<T extends CycleRowTiming>(
  rows: T[],
  now: Date = new Date(),
): T[] {
  const firstOpen = rows.findIndex(
    (c) =>
      c.status === 'ACTIVE' ||
      (c.endDate != null && new Date(c.endDate).getTime() >= now.getTime()),
  );
  return firstOpen === -1 ? rows : rows.slice(0, firstOpen);
}
