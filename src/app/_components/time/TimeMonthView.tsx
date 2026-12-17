"use client";

import { useMemo } from "react";
import { Badge, Group, Stack, Text, Tooltip } from "@mantine/core";
import { format, getISOWeek, isWeekend } from "date-fns";

import type { RangeReport } from "~/server/services/timeEntry/rangeReport";
import { formatMinutes } from "~/lib/time/rangeBoundaries";
import { Panel } from "~/app/_components/ui";

interface TimeMonthViewProps {
  report: Pick<RangeReport, "days"> | undefined;
  isLoading: boolean;
  /** The report failed to load; the page header says why. */
  isError?: boolean;
  onDayClick: (day: Date) => void;
}

/**
 * The Month tab (ticket 1034 astral.bee): every day of the month with its
 * calendar time, ISO weeks subtotalled, session time on hover. A click opens
 * the Day tab for that day.
 */
export function TimeMonthView({ report, isLoading, isError = false, onDayClick }: TimeMonthViewProps) {
  const weeks = useMemo(() => {
    const out: Array<{ week: number; days: RangeReport["days"]; minutes: number; sessionMinutes: number }> = [];
    for (const day of report?.days ?? []) {
      const week = getISOWeek(new Date(day.dayStart));
      let bucket = out[out.length - 1];
      if (bucket?.week !== week) {
        bucket = { week, days: [], minutes: 0, sessionMinutes: 0 };
        out.push(bucket);
      }
      bucket.days.push(day);
      bucket.minutes += day.attentionMinutes;
      bucket.sessionMinutes += day.sessionMinutes;
    }
    return out;
  }, [report]);

  return (
    <Panel radius="md" padding="md" className="flex-1 overflow-y-auto">
      {!report && isError ? (
        <Text c="dimmed" data-testid="month-unavailable">
          No totals to show for this month.
        </Text>
      ) : isLoading || !report ? (
        <Text c="dimmed">Loading…</Text>
      ) : (
        <Stack gap="lg">
          {weeks.map((w) => (
            <div key={`${w.week}-${String(w.days[0]?.dayStart)}`}>
              <Group justify="space-between" mb="xs">
                <Text fw={600} size="sm">
                  Week {w.week}
                </Text>
                <Tooltip label={`Session time ${formatMinutes(w.sessionMinutes)}`} withArrow>
                  <Text size="sm" fw={600} className="font-mono" data-testid="week-total">
                    {formatMinutes(w.minutes)}
                  </Text>
                </Tooltip>
              </Group>
              <Stack gap={4}>
                {w.days.map((d) => {
                  const date = new Date(d.dayStart);
                  const empty = d.attentionMinutes === 0 && d.sessionMinutes === 0;
                  return (
                    <Panel
                      key={date.toISOString()}
                      as="button"
                      type="button"
                      variant="muted"
                      radius="md"
                      padding="none"
                      interactive
                      data-testid="month-day"
                      onClick={() => onDayClick(date)}
                      className={`flex w-full items-center justify-between px-3 py-1.5 text-left ${
                        empty ? "opacity-60" : ""
                      }`}
                    >
                      <Group gap="xs">
                        <Text size="sm" fw={isWeekend(date) ? 400 : 500} c={isWeekend(date) ? "dimmed" : undefined}>
                          {format(date, "EEE, MMM d")}
                        </Text>
                        {d.proposedCount > 0 && (
                          <Badge size="xs" variant="outline" color="yellow">
                            {d.proposedCount} to confirm
                          </Badge>
                        )}
                      </Group>
                      <Tooltip
                        label={`Session time ${formatMinutes(d.sessionMinutes)}`}
                        withArrow
                        disabled={empty}
                      >
                        <Text size="sm" className="font-mono" c={empty ? "dimmed" : undefined}>
                          {formatMinutes(d.attentionMinutes)}
                        </Text>
                      </Tooltip>
                    </Panel>
                  );
                })}
              </Stack>
            </div>
          ))}
        </Stack>
      )}
    </Panel>
  );
}
