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
 * The trend rows for finished cycles only. A cycle still running — ACTIVE, or
 * ending after `now` — has partial numbers that drag every line toward zero,
 * so it is left out, as are planned cycles. Each row is judged on its own:
 * cycles of different products can overlap, so a running cycle can sit
 * before finished ones in the series. A COMPLETED cycle always counts, even
 * if it closed before its end date. Undated, non-active cycles (imported
 * history) count as finished.
 */
export function finishedCycles<T extends CycleRowTiming>(
  rows: T[],
  now: Date = new Date(),
): T[] {
  return rows.filter(
    (c) =>
      c.status === 'COMPLETED' ||
      (c.status !== 'ACTIVE' &&
        (c.endDate == null || new Date(c.endDate).getTime() < now.getTime())),
  );
}
