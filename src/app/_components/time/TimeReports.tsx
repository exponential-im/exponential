"use client";

import { useMemo } from "react";
import { Button, Group, Paper, Stack, Text, Title } from "@mantine/core";
import { IconDownload } from "@tabler/icons-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { format } from "date-fns";

import type { RangeReport } from "~/server/services/timeEntry/rangeReport";
import { toPlainText } from "~/lib/content/plainText";
import { rangeReportCsv } from "~/lib/time/rangeCsv";
import { RollupTooltip } from "./TimeDayView";
import { monthTotals } from "./TimeYearView";

type ReportInput = Pick<
  RangeReport,
  "days" | "byAction" | "byProject" | "byWorkspace" | "workspaceId" | "split"
>;

const SPLIT_CAPTION: Record<RangeReport["split"]["mode"], string> = {
  session: "overlapping sessions split evenly",
  workspace: "overlapping workspaces split evenly",
  primary: "overlaps billed to your primary workspace",
};

interface TimeReportsProps {
  report: ReportInput;
  /** Workspace name lookup by id, for the By workspace card and the CSV. */
  workspaceNames?: Map<string, string>;
  /** File name for the CSV export, without extension. */
  exportName?: string;
  /** Bars per day (Week, Month) or per month (Year). */
  bucket?: "day" | "month";
}

const hours = (mins: number) => +(mins / 60).toFixed(2);

/**
 * Reports for the range on /time (Week, custom range, Month), read from
 * `timeEntry.rangeReport`: overlapping minutes are split evenly between the
 * entries covering them, so every bar is calendar time and the bars of a
 * card add up to the range total (ticket 1033 icy.mango).
 *   1. By workspace (only when no workspace filter: a filtered view is one bar)
 *   2. By project
 *   3. By action (top 10)
 *   4. Daily totals
 * plus the CSV export a client report is sent from.
 */
export function TimeReports({ report, workspaceNames, exportName, bucket = "day" }: TimeReportsProps) {
  const { byWorkspace, byProject, byAction, byDay } = useMemo(() => {
    const workspaceRows = report.byWorkspace
      .filter((w) => w.minutes > 0)
      .map((w) => {
        const name = w.workspaceId
          ? (workspaceNames?.get(w.workspaceId) ?? "Workspace")
          : "No workspace";
        return { name, mins: w.minutes, hours: hours(w.minutes) };
      });
    const projectRows = report.byProject
      .filter((p) => p.minutes > 0)
      .map((p) => ({
        name: p.id === null ? "No project" : (p.name ?? "Project"),
        mins: p.minutes,
        hours: hours(p.minutes),
      }));
    const actionRows = report.byAction
      .filter((a) => a.minutes > 0)
      .slice(0, 10)
      .map((a) => ({
        // A chart label is SVG text: it cannot render the legacy HTML some
        // Action names still carry, so it shows the text a reader would see.
        name: toPlainText(a.name) || "Untitled",
        mins: a.minutes,
        hours: hours(a.minutes),
      }));
    const dayRows =
      bucket === "month"
        ? monthTotals(report.days).map((m) => {
            const label = format(m.month, "MMM");
            return { date: label, name: label, mins: m.attentionMinutes, hours: hours(m.attentionMinutes) };
          })
        : report.days
            .filter((d) => d.attentionMinutes > 0)
            .map((d) => {
              const label = format(new Date(d.dayStart), "EEE M/d");
              return { date: label, name: label, mins: d.attentionMinutes, hours: hours(d.attentionMinutes) };
            });
    return { byWorkspace: workspaceRows, byProject: projectRows, byAction: actionRows, byDay: dayRows };
  }, [report, workspaceNames, bucket]);

  if (byDay.every((d) => d.mins === 0) && byAction.length === 0) return null;

  const exportCsv = () => {
    const csv = rangeReportCsv(report, workspaceNames ?? new Map());
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${exportName ?? "time"}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Stack gap="md">
      <Group justify="space-between">
        <Text size="xs" c="dimmed">
          Calendar time: {SPLIT_CAPTION[report.split.mode]}, so each card adds up to the total.
        </Text>
        <Button
          size="xs"
          variant="default"
          leftSection={<IconDownload size={14} />}
          onClick={exportCsv}
        >
          Export CSV
        </Button>
      </Group>
      <Group gap="md" align="stretch" wrap="wrap">
        {report.workspaceId === null && byWorkspace.length > 1 && (
          <BarCard title="By workspace" rows={byWorkspace} labelWidth={120} />
        )}
        <BarCard title="By project" rows={byProject} labelWidth={120} />
        <BarCard title="By action (top 10)" rows={byAction} labelWidth={160} />
      </Group>

      <ReportCard
        title={bucket === "month" ? "Monthly totals" : "Daily totals"}
        empty={byDay.every((d) => d.mins === 0)}
      >
        <ResponsiveContainer width="100%" height={200}>
          <BarChart data={byDay}>
            <CartesianGrid strokeDasharray="2 2" stroke="var(--color-border-secondary)" />
            <XAxis dataKey="date" stroke="var(--color-text-muted)" fontSize={11} />
            <YAxis tickFormatter={(v) => `${v}h`} stroke="var(--color-text-muted)" fontSize={11} />
            <Tooltip cursor={{ fill: "var(--color-surface-hover)" }} content={<RollupTooltip />} />
            <Bar dataKey="hours" fill="var(--color-brand-primary)" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </ReportCard>
    </Stack>
  );
}

function BarCard({
  title,
  rows,
  labelWidth,
}: {
  title: string;
  rows: Array<{ name: string; mins: number; hours: number }>;
  labelWidth: number;
}) {
  return (
    <ReportCard title={title} empty={rows.length === 0}>
      <ResponsiveContainer width="100%" height={Math.max(88, rows.length * 28 + 32)}>
        <BarChart data={rows} layout="vertical" margin={{ left: 4, right: 20 }}>
          <CartesianGrid strokeDasharray="2 2" stroke="var(--color-border-secondary)" />
          <XAxis type="number" tickFormatter={(v) => `${v}h`} stroke="var(--color-text-muted)" fontSize={11} />
          <YAxis dataKey="name" type="category" stroke="var(--color-text-muted)" fontSize={11} width={labelWidth} />
          <Tooltip cursor={{ fill: "var(--color-surface-hover)" }} content={<RollupTooltip />} />
          <Bar dataKey="hours" fill="var(--color-brand-primary)" radius={[0, 4, 4, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </ReportCard>
  );
}

function ReportCard({
  title,
  children,
  empty,
}: {
  title: string;
  children: React.ReactNode;
  empty?: boolean;
}) {
  return (
    <Paper
      p="md"
      radius="md"
      className="min-w-[320px] flex-1 overflow-hidden border-border-primary bg-surface-secondary"
    >
      <Title order={5} className="text-text-primary" mb="sm">
        {title}
      </Title>
      {empty ? (
        <Text c="dimmed" size="sm">
          Nothing to show.
        </Text>
      ) : (
        children
      )}
    </Paper>
  );
}
