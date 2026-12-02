"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ActionIcon,
  Badge,
  Group,
  Paper,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  Text,
  Title,
  Tooltip,
} from "@mantine/core";
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import { useLocalStorage } from "@mantine/hooks";
import { DocsHelpLink } from "~/app/_components/docs/DocsHelpLink";
import { DatePickerInput, MonthPickerInput } from "@mantine/dates";
import {
  addMonths,
  endOfDay,
  endOfMonth,
  endOfWeek,
  format,
  isValid,
  parse,
  startOfDay,
  startOfMonth,
  startOfWeek,
  startOfYear,
  endOfYear,
  addYears,
} from "date-fns";

import { api } from "~/trpc/react";
import { TimeEntryModal } from "~/app/_components/TimeEntryModal";
import { TimeReports } from "./TimeReports";
import { TimeDayView } from "./TimeDayView";
import { AutoConfirmToggle } from "./AutoConfirmToggle";
import { TimeMonthView } from "./TimeMonthView";
import { TimeYearView } from "./TimeYearView";
import { formatMinutes } from "~/lib/time/rangeBoundaries";
import type { TimeSplitMode } from "~/server/services/timeEntry/dayReport";
import type { CalendarTimeEntry } from "~/app/_components/calendar/types";
import { toPlainText } from "~/lib/content/plainText";
import { flagForgottenTimers } from "~/lib/time/forgottenTimer";

// Stable reference so the `entries` memo doesn't re-run on every render when
// the query is undefined (a fresh `[]` literal would change identity).
const EMPTY_ENTRIES: CalendarTimeEntry[] = [];

const formatMins = formatMinutes;

type TimeView = "day" | "week" | "month" | "year";

const SPLIT_OPTIONS: Array<{ value: TimeSplitMode; label: string; description: string }> = [
  {
    value: "session",
    label: "Split by session",
    description: "A minute shared by several sessions is divided evenly between the sessions.",
  },
  {
    value: "workspace",
    label: "Split by workspace",
    description:
      "A minute shared by several workspaces is divided evenly between the workspaces, however many sessions each had open.",
  },
  {
    value: "primary",
    label: "Primary workspace",
    description:
      "A minute your primary workspace shares with others is billed to the primary workspace in full. Minutes it isn't in are split by workspace.",
  },
];

const VIEWS: TimeView[] = ["day", "week", "month", "year"];

/**
 * `?view=month&month=2026-11` / `?view=year&year=2026` → the view, month and
 * year a shared link opens on.
 */
function readUrlState(): { view: TimeView; month: Date; year: Date } {
  const params = new URLSearchParams(window.location.search);
  const view = params.get("view");
  const month = params.get("month");
  const year = params.get("year");
  const parsedMonth = month ? parse(month, "yyyy-MM", new Date()) : null;
  const parsedYear = year ? parse(year, "yyyy", new Date()) : null;
  return {
    view: VIEWS.find((v) => v === view) ?? "week",
    month: parsedMonth && isValid(parsedMonth) ? startOfMonth(parsedMonth) : startOfMonth(new Date()),
    year: parsedYear && isValid(parsedYear) ? startOfYear(parsedYear) : startOfYear(new Date()),
  };
}

function entryMinutes(entry: { startedAt: Date; endedAt: Date | null }): number {
  const end = entry.endedAt ?? new Date();
  const ms = end.getTime() - new Date(entry.startedAt).getTime();
  if (ms <= 0) return 0;
  return Math.round(ms / 60_000);
}

/**
 * User-global `/time` page: Day, Week (or any range) and Month tabs. Range and
 * Month totals are calendar time from `timeEntry.rangeReport` (each minute
 * counted once, tickets 1033 icy.mango / 1034 astral.bee), session time as the
 * secondary figure. Workspace filter (default: all) shows that workspace's
 * share. The tab and month live in the URL (`?view=month&month=2026-11`);
 * range and workspace are local state. Click a row → TimeEntryModal.
 */
export function TimePageContent() {
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [range, setRange] = useState<[Date | null, Date | null]>(() => {
    const now = new Date();
    return [
      startOfWeek(now, { weekStartsOn: 1 }),
      endOfWeek(now, { weekStartsOn: 1 }),
    ];
  });

  const [selectedEntry, setSelectedEntry] = useState<CalendarTimeEntry | null>(null);
  const [modalOpened, setModalOpened] = useState(false);
  // Day: the worklog's day view (dayReport). Week: the list this page has
  // always shown. Both open the same TimeEntryModal.
  const [view, setView] = useState<TimeView>("week");
  const [month, setMonth] = useState<Date>(() => startOfMonth(new Date()));
  const [year, setYear] = useState<Date>(() => startOfYear(new Date()));
  const [urlRead, setUrlRead] = useState(false);
  const [day, setDay] = useState<Date>(() => startOfDay(new Date()));
  const [confirmedOnly, setConfirmedOnly] = useState(false);
  // How overlapping minutes are divided between workspaces: a per-browser
  // choice for now (no account setting exists for it).
  const [splitMode, setSplitMode] = useLocalStorage<TimeSplitMode>({
    key: "time.split.mode",
    defaultValue: "session",
  });
  const [primaryWorkspaceId, setPrimaryWorkspaceId] = useLocalStorage<string | null>({
    key: "time.split.primaryWorkspaceId",
    defaultValue: null,
  });

  // Read the URL after mount, not in the useState initialisers: the server
  // render has no URL, and a different first client render is a hydration error.
  useEffect(() => {
    const fromUrl = readUrlState();
    setView(fromUrl.view);
    setMonth(fromUrl.month);
    setYear(fromUrl.year);
    setUrlRead(true);
  }, []);

  // Keep the tab and month in the address bar so a link opens the same view.
  // replaceState, not the router: no RSC refetch for a tab click.
  useEffect(() => {
    if (!urlRead) return;
    const params = new URLSearchParams(window.location.search);
    params.set("view", view);
    if (view === "month") params.set("month", format(month, "yyyy-MM"));
    else params.delete("month");
    if (view === "year") params.set("year", format(year, "yyyy"));
    else params.delete("year");
    window.history.replaceState(window.history.state, "", `${window.location.pathname}?${params.toString()}`);
  }, [view, month, year, urlRead]);

  const startDate = range[0] ?? startOfWeek(new Date(), { weekStartsOn: 1 });
  const endDate = endOfDay(range[1] ?? endOfWeek(new Date(), { weekStartsOn: 1 }));

  const { data: workspaces } = api.workspace.list.useQuery();
  // A saved primary workspace the person has since left or deleted counts as
  // none, so the picker asks again instead of silently splitting by workspace.
  const primary =
    workspaces && !workspaces.some((w) => w.id === primaryWorkspaceId) ? null : primaryWorkspaceId;

  const { data: entriesData, isLoading } = api.timeEntry.listByDateRange.useQuery({
    startDate,
    endDate,
    workspaceId: workspaceId ?? undefined,
  }, { enabled: view === "week" });
  const entries: CalendarTimeEntry[] = entriesData ?? EMPTY_ENTRIES;

  // Calendar time for the range the tab shows (Week/range, Month or Year).
  const reportStart = view === "year" ? year : view === "month" ? month : startDate;
  const reportEnd = view === "year" ? endOfYear(year) : view === "month" ? endOfMonth(month) : endDate;
  // The browser's zone: the server turns the two dates into its midnights.
  const timeZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);

  const {
    data: rangeReport,
    isLoading: reportLoading,
    error: reportError,
  } = api.timeEntry.rangeReport.useQuery(
    {
      from: format(reportStart, "yyyy-MM-dd"),
      to: format(reportEnd, "yyyy-MM-dd"),
      timeZone,
      workspaceId: workspaceId ?? undefined,
      confirmedOnly,
      split: { mode: splitMode, primaryWorkspaceId: splitMode === "primary" ? primary : null },
    },
    { enabled: view !== "day" },
  );
  const dayTotals = useMemo(() => {
    const m = new Map<string, { attention: number; session: number }>();
    for (const d of rangeReport?.days ?? []) {
      m.set(startOfDay(new Date(d.dayStart)).toISOString(), {
        attention: d.attentionMinutes,
        session: d.sessionMinutes,
      });
    }
    return m;
  }, [rangeReport]);
  const workspaceNames = useMemo(
    () => new Map((workspaces ?? []).map((w) => [w.id, w.name])),
    [workspaces],
  );

  const { groups } = useMemo(() => {
    const byDay = new Map<string, CalendarTimeEntry[]>();
    for (const e of entries) {
      const key = startOfDay(new Date(e.startedAt)).toISOString();
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key)!.push(e);
    }
    // Sort each day's entries oldest-first chronologically
    for (const arr of byDay.values()) {
      arr.sort(
        (a, b) =>
          new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime(),
      );
    }
    // Days descending (most recent first)
    const sortedKeys = [...byDay.keys()].sort((a, b) => b.localeCompare(a));
    return {
      groups: sortedKeys.map((k) => ({ date: new Date(k), entries: byDay.get(k)! })),
    };
  }, [entries]);

  const workspaceOptions = useMemo(
    () => [
      { value: "", label: "All workspaces" },
      ...(workspaces ?? []).map((w) => ({ value: w.id, label: w.name })),
    ],
    [workspaces],
  );

  return (
    <div className="flex h-full flex-col gap-4 p-4">
      <Group justify="space-between" align="flex-start">
        <div>
          <div className="flex items-center gap-2">
            <Title order={2} className="text-text-primary">
              Time
            </Title>
            <DocsHelpLink pathname="/time" />
          </div>
          {view !== "day" && reportError && (
            <Text size="sm" c="red" mt={4} data-testid="range-error">
              {reportError.data?.code === "BAD_REQUEST"
                ? "That range is too long to total: pick at most about a year."
                : "Couldn't load the totals for this range."}
            </Text>
          )}
          {view !== "day" && !reportError && (
            <Text size="sm" c="dimmed" mt={4} data-testid="range-totals">
              {view === "year"
                ? format(year, "yyyy")
                : view === "month"
                  ? format(month, "MMMM yyyy")
                  : "Range"}
              :{" "}
              <Tooltip
                label="Calendar time: each minute counted once, however many sessions ran in parallel"
                withArrow
                multiline
                w={260}
              >
                <span className="font-mono font-semibold text-text-primary">
                  {rangeReport ? formatMins(rangeReport.attentionMinutes) : "…"}
                </span>
              </Tooltip>
              <span className="mx-2">·</span>
              Session time:{" "}
              <span className="font-mono">
                {rangeReport ? formatMins(rangeReport.sessionMinutes) : "…"}
              </span>
              {rangeReport && rangeReport.daysWithProposed > 0 && (
                <>
                  <span className="mx-2">·</span>
                  <span className="text-text-secondary">
                    {rangeReport.daysWithProposed} day
                    {rangeReport.daysWithProposed === 1 ? "" : "s"} to confirm
                  </span>
                </>
              )}
            </Text>
          )}
        </div>
        <Group gap="sm">
          <AutoConfirmToggle />
          {view !== "day" && (
            <Tooltip
              label={SPLIT_OPTIONS.find((o) => o.value === splitMode)?.description}
              withArrow
              multiline
              w={280}
            >
              <Select
                aria-label="How overlapping time is split"
                value={splitMode}
                onChange={(v) => v && setSplitMode(v as TimeSplitMode)}
                data={SPLIT_OPTIONS.map(({ value, label }) => ({ value, label }))}
                allowDeselect={false}
                w={180}
                data-testid="split-mode"
              />
            </Tooltip>
          )}
          {view !== "day" && splitMode === "primary" && (
            <Select
              aria-label="Primary workspace"
              placeholder="Pick one"
              leftSection={
                <Text size="xs" c="dimmed">
                  Primary
                </Text>
              }
              leftSectionWidth={62}
              value={primary}
              onChange={(v) => setPrimaryWorkspaceId(v)}
              data={(workspaces ?? []).map((w) => ({ value: w.id, label: w.name }))}
              allowDeselect={false}
              w={220}
              data-testid="primary-workspace"
            />
          )}
          {view !== "day" && (
            <Switch
              label="Confirmed only"
              checked={confirmedOnly}
              onChange={(e) => setConfirmedOnly(e.currentTarget.checked)}
              size="sm"
            />
          )}
          <SegmentedControl
            value={view}
            onChange={(v) => setView(v as TimeView)}
            data={[
              { label: "Day", value: "day" },
              { label: "Week", value: "week" },
              { label: "Month", value: "month" },
              { label: "Year", value: "year" },
            ]}
            size="sm"
          />
          <Select
            placeholder="All workspaces"
            value={workspaceId ?? ""}
            onChange={(v) => setWorkspaceId(v ? v : null)}
            data={workspaceOptions}
            allowDeselect={false}
            w={220}
          />
          {/* Keyed: without one React reconciles these two into a single
              DatePickerInput whose `type` flips between "default" and
              "range", which trips Mantine's own type-change guard (a console
              error, and a value reset for an uncontrolled picker). */}
          {view === "year" ? (
            <Group key="year" gap={4} wrap="nowrap">
              <ActionIcon
                variant="default"
                aria-label="Previous year"
                onClick={() => setYear((y) => addYears(y, -1))}
              >
                <IconChevronLeft size={16} />
              </ActionIcon>
              <Text size="sm" fw={500} w={56} ta="center" data-testid="year-label">
                {format(year, "yyyy")}
              </Text>
              <ActionIcon
                variant="default"
                aria-label="Next year"
                onClick={() => setYear((y) => addYears(y, 1))}
              >
                <IconChevronRight size={16} />
              </ActionIcon>
            </Group>
          ) : view === "month" ? (
            <Group key="month" gap={4} wrap="nowrap">
              <ActionIcon
                variant="default"
                aria-label="Previous month"
                onClick={() => setMonth((m) => addMonths(m, -1))}
              >
                <IconChevronLeft size={16} />
              </ActionIcon>
              <MonthPickerInput
                value={month}
                onChange={(v) => v && setMonth(startOfMonth(new Date(v)))}
                // Mantine formats with dayjs, where YYYY is the calendar
                // year (date-fns' yyyy); not the ISO week-year.
                valueFormat="MMMM YYYY"
                w={160}
              />
              <ActionIcon
                variant="default"
                aria-label="Next month"
                onClick={() => setMonth((m) => addMonths(m, 1))}
              >
                <IconChevronRight size={16} />
              </ActionIcon>
            </Group>
          ) : view === "day" ? (
            <DatePickerInput
              key="day"
              value={day}
              onChange={(v) => v && setDay(startOfDay(new Date(v)))}
              valueFormat="ddd, MMM D"
              w={180}
            />
          ) : (
            <DatePickerInput
              key="range"
              type="range"
              value={range}
              onChange={(v) =>
                setRange([v[0] ? new Date(v[0]) : null, v[1] ? new Date(v[1]) : null])
              }
              valueFormat="MMM D"
              w={260}
            />
          )}
        </Group>
      </Group>

      {view === "year" ? (
        <TimeYearView
          report={rangeReport}
          isLoading={reportLoading}
          isError={reportError !== null}
          onMonthClick={(m) => {
            setMonth(startOfMonth(m));
            setView("month");
          }}
        />
      ) : view === "month" ? (
        <TimeMonthView
          report={rangeReport}
          isLoading={reportLoading}
          isError={reportError !== null}
          onDayClick={(d) => {
            setDay(startOfDay(d));
            setView("day");
          }}
        />
      ) : view === "day" ? (
        <TimeDayView
          date={day}
          workspaceId={workspaceId}
          onEntryClick={(e) => {
            setSelectedEntry(e);
            setModalOpened(true);
          }}
        />
      ) : (
      <Paper
        p="md"
        radius="md"
        className="flex-1 overflow-y-auto border-border-primary bg-surface-secondary"
      >
        {isLoading ? (
          <Text c="dimmed">Loading…</Text>
        ) : groups.length === 0 ? (
          <Stack align="center" py="xl">
            <Text c="dimmed">No time entries in this range.</Text>
          </Stack>
        ) : (
          <Stack gap="lg">
            {groups.map((group) => {
              const totals = dayTotals.get(group.date.toISOString());
              // A manual entry ending over an hour after the day's last other
              // activity is probably a Timer nobody stopped: flagged, never edited.
              const forgotten = flagForgottenTimers(group.entries);
              return (
                <div key={group.date.toISOString()}>
                  <Group justify="space-between" mb="xs">
                    <Text fw={600} size="sm">
                      {format(group.date, "EEEE, MMM d")}
                    </Text>
                    <Tooltip
                      label={`Session time ${totals ? formatMins(totals.session) : "…"}`}
                      withArrow
                    >
                      <Text size="xs" c="dimmed" className="font-mono" data-testid="day-total">
                        {totals ? formatMins(totals.attention) : "…"}
                      </Text>
                    </Tooltip>
                  </Group>
                  <Stack gap={6}>
                    {group.entries.map((e) => {
                      const mins = entryMinutes({
                        startedAt: new Date(e.startedAt),
                        endedAt: e.endedAt ? new Date(e.endedAt) : null,
                      });
                      const isRunning = e.endedAt === null;
                      const isProposed = e.status === "PROPOSED";
                      return (
                        <button
                          key={e.id}
                          type="button"
                          data-status={e.status}
                          className={`flex w-full items-center justify-between rounded border border-border-primary bg-background-primary px-3 py-2 text-left hover:bg-surface-hover ${
                            isProposed ? "border-dashed" : ""
                          }`}
                          onClick={() => {
                            setSelectedEntry(e);
                            setModalOpened(true);
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            {/* `component="div"`: Text is a <p> by default and
                                the Badges below it are <div>s, which is invalid
                                HTML and a hydration error. */}
                            <Text
                              component="div"
                              size="sm"
                              className="truncate text-text-primary"
                              fw={500}
                            >
                              {toPlainText(e.action?.name) || "Untitled"}
                              {isRunning && (
                                <span className="ml-2 text-xs text-brand-primary">
                                  · running
                                </span>
                              )}
                              {isProposed && (
                                <Badge
                                  size="xs"
                                  variant="outline"
                                  color="yellow"
                                  ml={8}
                                  className="align-middle"
                                >
                                  proposed
                                </Badge>
                              )}
                              {forgotten.has(e.id) && (
                                <Tooltip
                                  label="Ends more than an hour after your last recorded activity that day. Left as you made it; edit it if the timer ran on."
                                  withArrow
                                  multiline
                                  w={280}
                                >
                                  <Badge
                                    size="xs"
                                    variant="light"
                                    color="orange"
                                    ml={8}
                                    className="align-middle"
                                    data-flag="forgotten-timer"
                                  >
                                    forgotten timer?
                                  </Badge>
                                </Tooltip>
                              )}
                            </Text>
                            <Text size="xs" c="dimmed">
                              {format(new Date(e.startedAt), "h:mm a")} –{" "}
                              {e.endedAt
                                ? format(new Date(e.endedAt), "h:mm a")
                                : "now"}
                              {e.note ? ` · ${e.note}` : ""}
                            </Text>
                          </div>
                          <Text size="sm" className="font-mono" c="dimmed">
                            {formatMins(mins)}
                          </Text>
                        </button>
                      );
                    })}
                  </Stack>
                </div>
              );
            })}
          </Stack>
        )}
      </Paper>

      )}

      {view !== "day" && rangeReport && (
        <TimeReports
          report={rangeReport}
          workspaceNames={workspaceNames}
          bucket={view === "year" ? "month" : "day"}
          exportName={`time-${format(reportStart, "yyyy-MM-dd")}-${format(reportEnd, "yyyy-MM-dd")}${
            workspaceId ? `-${workspaceNames.get(workspaceId) ?? "workspace"}` : ""
          }${confirmedOnly ? "-confirmed" : ""}`}
        />
      )}

      <TimeEntryModal
        entry={selectedEntry}
        opened={modalOpened}
        onClose={() => {
          setModalOpened(false);
          setSelectedEntry(null);
        }}
      />
    </div>
  );
}
