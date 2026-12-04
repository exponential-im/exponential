"use client";

import { useMemo } from "react";
import { Badge, Group, Stack, Text, Tooltip } from "@mantine/core";
import { format, startOfMonth } from "date-fns";

import type { RangeReport } from "~/server/services/timeEntry/rangeReport";
import { formatMinutes } from "~/lib/time/rangeBoundaries";
import { Panel } from "~/app/_components/ui";

export interface MonthTotal {
  month: Date;
  attentionMinutes: number;
  sessionMinutes: number;
  /** Days in the month with at least one PROPOSED entry. */
  daysToConfirm: number;
}

/** A range report's days rolled up into calendar months, in order. */
export function monthTotals(days: RangeReport["days"]): MonthTotal[] {
  const out: MonthTotal[] = [];
  for (const day of days) {
    const month = startOfMonth(new Date(day.dayStart));
    let row = out[out.length - 1];
    if (row?.month.getTime() !== month.getTime()) {
      row = { month, attentionMinutes: 0, sessionMinutes: 0, daysToConfirm: 0 };
      out.push(row);
    }
    row.attentionMinutes += day.attentionMinutes;
    row.sessionMinutes += day.sessionMinutes;
    if (day.proposedCount > 0) row.daysToConfirm += 1;
  }
  return out;
}

interface TimeYearViewProps {
  report: Pick<RangeReport, "days"> | undefined;
  isLoading: boolean;
  /** The report failed to load; the page header says why. */
  isError?: boolean;
  onMonthClick: (month: Date) => void;
}

/**
 * The Year tab: every month with its calendar time, session time on hover and
 * how many days still have time to confirm. A click opens that month.
 */
export function TimeYearView({ report, isLoading, isError = false, onMonthClick }: TimeYearViewProps) {
  const months = useMemo(() => monthTotals(report?.days ?? []), [report]);

  return (
    <Panel radius="md" padding="md" className="flex-1 overflow-y-auto">
      {!report && isError ? (
        <Text c="dimmed" data-testid="year-unavailable">
          No totals to show for this year.
        </Text>
      ) : isLoading || !report ? (
        <Text c="dimmed">Loading…</Text>
      ) : (
        <Stack gap={4}>
          {months.map((m) => {
            const empty = m.attentionMinutes === 0 && m.sessionMinutes === 0;
            return (
              <Panel
                key={m.month.toISOString()}
                as="button"
                type="button"
                variant="muted"
                radius="md"
                padding="none"
                interactive
                data-testid="year-month"
                onClick={() => onMonthClick(m.month)}
                className={`flex w-full items-center justify-between px-3 py-2 text-left ${
                  empty ? "opacity-60" : ""
                }`}
              >
                <Group gap="xs">
                  <Text size="sm" fw={500}>
                    {format(m.month, "MMMM")}
                  </Text>
                  {m.daysToConfirm > 0 && (
                    <Badge size="xs" variant="outline" color="yellow">
                      {m.daysToConfirm} day{m.daysToConfirm === 1 ? "" : "s"} to confirm
                    </Badge>
                  )}
                </Group>
                <Tooltip
                  label={`Session time ${formatMinutes(m.sessionMinutes)}`}
                  withArrow
                  disabled={empty}
                >
                  <Text size="sm" className="font-mono" c={empty ? "dimmed" : undefined}>
                    {formatMinutes(m.attentionMinutes)}
                  </Text>
                </Tooltip>
              </Panel>
            );
          })}
        </Stack>
      )}
    </Panel>
  );
}
