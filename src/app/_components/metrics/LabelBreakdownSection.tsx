'use client';

import { useMemo, useState } from 'react';
import { keepPreviousData } from '@tanstack/react-query';
import { Group, SegmentedControl, Select, Stack, Text, UnstyledButton } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { IconChartLine, IconChartPie } from '@tabler/icons-react';
import {
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api, type RouterOutputs } from '~/trpc/react';
import { Panel } from '~/app/_components/ui';
import { getTagMantineColor } from '~/utils/tagColors';
import { formatMinutes } from './format';
import { useMachineFiledFilter } from './MachineFiledSwitch';

type Breakdown = RouterOutputs['sprintAnalytics']['getLabelBreakdown']['labels'];
type Measure = 'tickets' | 'points' | 'minutes';
type Dimension = 'labels' | 'pillars';
type ChartKind = 'donut' | 'line';
type Trend = RouterOutputs['sprintAnalytics']['getLabelTrend'];

const ALL_TIME = 'all';
/** Slices past this many fold into "Other" so the pie stays readable. */
const MAX_SLICES = 8;

const MEASURES: { value: Measure; label: string }[] = [
  { value: 'tickets', label: 'Tickets' },
  { value: 'points', label: 'Points' },
  { value: 'minutes', label: 'Time' },
];

/**
 * Fallbacks when two labels share a colour key (many map to the same Mantine
 * colour), so neighbouring slices never look like one.
 */
const PALETTE = [
  'blue', 'teal', 'orange', 'grape', 'yellow', 'cyan', 'pink', 'lime',
  'violet', 'red', 'green', 'indigo',
];
const UNTAGGED_COLOR = 'var(--mantine-color-gray-5)';
const OTHER_COLOR = 'var(--mantine-color-gray-7)';

const mantineVar = (color: string) => `var(--mantine-color-${color}-6)`;

interface Slice {
  key: string;
  name: string;
  color: string;
  value: number;
  /**
   * Distinct tickets with logged time. Null for "Other": a ticket carrying
   * several folded labels sits in each of their counts, so they don't add up.
   */
  timedTickets: number | null;
  minutes: number;
}

function formatValue(measure: Measure, value: number): string {
  if (measure === 'minutes') return formatMinutes(Math.round(value));
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function unitFor(measure: Measure, value: number): string {
  if (measure === 'minutes') return 'logged';
  if (measure === 'points') return value === 1 ? 'point' : 'points';
  return value === 1 ? 'ticket' : 'tickets';
}

/** Distinct colours per series: a label's own colour unless already taken. */
function colorPicker() {
  const used = new Set<string>();
  return (colorKey: string | null) => {
    const preferred = colorKey ? getTagMantineColor(colorKey) : null;
    const color =
      preferred && preferred !== 'gray' && !used.has(preferred)
        ? preferred
        : (PALETTE.find((c) => !used.has(c)) ?? preferred ?? 'gray');
    used.add(color);
    return mantineVar(color);
  };
}

/** Breakdown rows → pie slices: distinct colours, top N, the rest as "Other". */
function toSlices(breakdown: Breakdown, measure: Measure): Slice[] {
  const rows = breakdown.slices.filter((s) => s[measure] > 0);
  const tagged = rows.filter((s) => s.tagId != null).sort((a, b) => b[measure] - a[measure]);
  const untagged = rows.find((s) => s.tagId == null);
  const pickColor = colorPicker();

  const shown = tagged.slice(0, MAX_SLICES);
  const rest = tagged.slice(MAX_SLICES);
  const slices: Slice[] = shown.map((s) => ({
    key: s.tagId ?? 'none',
    name: s.name,
    color: pickColor(s.color),
    value: s[measure],
    timedTickets: s.timedTickets,
    minutes: s.minutes,
  }));
  if (rest.length > 0) {
    slices.push({
      key: 'other',
      name: `Other (${rest.length})`,
      color: OTHER_COLOR,
      value: rest.reduce((n, s) => n + s[measure], 0),
      timedTickets: null,
      minutes: rest.reduce((n, s) => n + s.minutes, 0),
    });
  }
  if (untagged) {
    slices.push({
      key: 'none',
      name: untagged.name,
      color: UNTAGGED_COLOR,
      value: untagged[measure],
      timedTickets: untagged.timedTickets,
      minutes: untagged.minutes,
    });
  }
  return slices;
}

interface Series {
  key: string;
  name: string;
  color: string;
}

/**
 * Per-cycle breakdowns → one line per label: the top N labels across all the
 * cycles shown, the rest folded into "Other", then the untagged line.
 */
function toTrend(
  trend: Trend,
  dimension: Dimension,
  measure: Measure,
): { series: Series[]; rows: Record<string, number | string>[] } {
  const totals = new Map<string, { name: string; color: string | null; value: number }>();
  let untaggedName: string | null = null;
  for (const point of trend) {
    for (const s of point[dimension].slices) {
      if (s[measure] <= 0) continue;
      if (s.tagId == null) {
        untaggedName = s.name;
        continue;
      }
      const t = totals.get(s.tagId) ?? { name: s.name, color: s.color, value: 0 };
      t.value += s[measure];
      totals.set(s.tagId, t);
    }
  }

  const ranked = [...totals.entries()].sort((a, b) => b[1].value - a[1].value);
  const shown = ranked.slice(0, MAX_SLICES);
  const shownIds = new Set(shown.map(([id]) => id));
  const pickColor = colorPicker();
  const series: Series[] = shown.map(([id, t]) => ({
    key: id,
    name: t.name,
    color: pickColor(t.color),
  }));
  const restCount = ranked.length - shown.length;
  if (restCount > 0) {
    series.push({ key: 'other', name: `Other (${restCount})`, color: OTHER_COLOR });
  }
  if (untaggedName) series.push({ key: 'none', name: untaggedName, color: UNTAGGED_COLOR });

  const round = (v: number) => (measure === 'minutes' ? Math.round(v) : Math.round(v * 10) / 10);
  const rows = trend.map((point) => {
    const row: Record<string, number | string> = { name: point.cycleName };
    for (const s of series) row[s.key] = 0;
    for (const s of point[dimension].slices) {
      const key = s.tagId == null ? 'none' : shownIds.has(s.tagId) ? s.tagId : 'other';
      if (key in row) row[key] = Number(row[key]) + s[measure];
    }
    for (const s of series) row[s.key] = round(Number(row[s.key]));
    return row;
  });
  return { series, rows };
}

/**
 * "Where the work goes" — a donut of tickets, points or logged time by label
 * (or Pillar), scoped to one cycle or all time. Multi-label tickets are split
 * evenly across their labels so the slices add up to the whole.
 */
export function LabelBreakdownSection({
  workspaceId,
  memberIds,
  cycleOptions,
}: {
  workspaceId: string;
  memberIds: string[];
  cycleOptions: { value: string; label: string }[];
}) {
  const [measure, setMeasure] = useLocalStorage<Measure>({
    key: 'metrics:label-breakdown-measure',
    defaultValue: 'tickets',
  });
  const [dimension, setDimension] = useLocalStorage<Dimension>({
    key: 'metrics:label-breakdown-dimension',
    defaultValue: 'labels',
  });
  const [chart, setChart] = useLocalStorage<ChartKind>({
    key: 'metrics:label-breakdown-chart',
    defaultValue: 'donut',
  });
  const [scope, setScope] = useState<string>(ALL_TIME);
  const [hovered, setHovered] = useState<string | null>(null);

  const scopeValid = scope === ALL_TIME || cycleOptions.some((c) => c.value === scope);
  const cycleId = scopeValid && scope !== ALL_TIME ? scope : undefined;

  const [excludeMachineFiled] = useMachineFiledFilter();
  const { data, isLoading } = api.sprintAnalytics.getLabelBreakdown.useQuery(
    {
      workspaceId,
      cycleId,
      memberIds: memberIds.length > 0 ? memberIds : undefined,
      excludeMachineFiled,
    },
    { placeholderData: keepPreviousData, enabled: chart === 'donut' },
  );
  const { data: trendData, isLoading: trendLoading } = api.sprintAnalytics.getLabelTrend.useQuery(
    {
      workspaceId,
      memberIds: memberIds.length > 0 ? memberIds : undefined,
      excludeMachineFiled,
    },
    { placeholderData: keepPreviousData, enabled: chart === 'line' },
  );
  const trend = useMemo(
    () => (trendData ? toTrend(trendData, dimension, measure) : null),
    [trendData, dimension, measure],
  );

  const breakdown = data?.[dimension];
  const slices = useMemo(
    () => (breakdown ? toSlices(breakdown, measure) : []),
    [breakdown, measure],
  );
  const total = breakdown?.totals[measure] ?? 0;
  const focus = slices.find((s) => s.key === hovered);

  return (
    <Stack gap="md">
      <Group justify="space-between" align="flex-start" gap="sm">
        <div>
          <Text fw={600} size="lg" className="text-text-primary">
            Where the work goes
          </Text>
          <Text size="sm" className="text-text-secondary">
            Started and finished tickets, and the time logged on them, by{' '}
            {dimension === 'labels' ? 'label' : 'Pillar'}
            {chart === 'line' ? ', cycle by cycle' : ''}
          </Text>
        </div>
        <Group gap="xs" wrap="wrap">
          <SegmentedControl
            size="xs"
            aria-label="Group by"
            value={dimension}
            onChange={(v) => setDimension(v as Dimension)}
            data={[
              { value: 'labels', label: 'Labels' },
              { value: 'pillars', label: 'Pillars' },
            ]}
          />
          <SegmentedControl
            size="xs"
            aria-label="Measure"
            value={measure}
            onChange={(v) => setMeasure(v as Measure)}
            data={MEASURES}
          />
          <SegmentedControl
            size="xs"
            aria-label="Chart type"
            value={chart}
            onChange={(v) => setChart(v as ChartKind)}
            data={[
              {
                value: 'donut',
                label: <IconChartPie size={14} aria-label="Donut" className="block" />,
              },
              {
                value: 'line',
                label: <IconChartLine size={14} aria-label="Line" className="block" />,
              },
            ]}
          />
          {chart === 'donut' && (
          <Select
            aria-label="Label breakdown scope"
            data={[{ value: ALL_TIME, label: 'All time' }, ...cycleOptions]}
            value={scopeValid ? scope : ALL_TIME}
            onChange={(v) => setScope(v ?? ALL_TIME)}
            allowDeselect={false}
            checkIconPosition="right"
            w={200}
            size="xs"
          />
          )}
        </Group>
      </Group>

      <Panel>
        {chart === 'line' ? (
          trendLoading && !trendData ? (
            <div className="h-64 animate-pulse rounded-md bg-surface-hover" />
          ) : !trend || trend.series.length === 0 ? (
            <Group gap="xs" className="py-6">
              <IconChartLine size={16} className="text-text-muted" />
              <Text size="sm" className="text-text-muted">
                No cycle has {measure === 'minutes' ? 'confirmed time on tickets' : 'started tickets'}{' '}
                yet.
              </Text>
            </Group>
          ) : (
            <Stack gap="sm">
              <ResponsiveContainer width="100%" height={300}>
                <LineChart data={trend.rows} margin={{ top: 8, right: 8, bottom: 8, left: -8 }}>
                  <CartesianGrid strokeDasharray="2 2" stroke="var(--color-border-secondary)" />
                  <XAxis
                    dataKey="name"
                    stroke="var(--color-text-muted)"
                    fontSize={11}
                    interval="preserveStartEnd"
                    minTickGap={8}
                  />
                  <YAxis
                    stroke="var(--color-text-muted)"
                    fontSize={11}
                    allowDecimals={measure !== 'tickets'}
                    tickFormatter={(v: number) =>
                      measure === 'minutes' ? formatMinutes(v) : String(v)
                    }
                  />
                  <Tooltip
                    contentStyle={{
                      background: 'var(--color-surface-primary)',
                      border: '1px solid var(--color-border-primary)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 12,
                    }}
                    labelStyle={{ color: 'var(--color-text-primary)', fontWeight: 600 }}
                    itemSorter={(item) => -Number(item.value ?? 0)}
                    formatter={(v: number) => formatValue(measure, v)}
                  />
                  {trend.series.map((s) => (
                    <Line
                      key={s.key}
                      type="monotone"
                      dataKey={s.key}
                      name={s.name}
                      stroke={s.color}
                      strokeWidth={hovered === s.key ? 3 : 2}
                      strokeOpacity={hovered && hovered !== s.key ? 0.25 : 1}
                      dot={{ r: 3 }}
                      activeDot={{ r: 5 }}
                      isAnimationActive={false}
                    />
                  ))}
                </LineChart>
              </ResponsiveContainer>
              <Group gap="xs" wrap="wrap">
                {trend.series.map((s) => (
                  <UnstyledButton
                    key={s.key}
                    onMouseEnter={() => setHovered(s.key)}
                    onMouseLeave={() => setHovered(null)}
                    onFocus={() => setHovered(s.key)}
                    onBlur={() => setHovered(null)}
                    className={`flex items-center gap-2 rounded-md px-2 py-1 text-xs text-text-primary transition-colors ${
                      hovered === s.key ? 'bg-surface-hover' : ''
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: s.color }}
                    />
                    {s.name}
                  </UnstyledButton>
                ))}
              </Group>
            </Stack>
          )
        ) : isLoading && !data ? (
          <div className="h-64 animate-pulse rounded-md bg-surface-hover" />
        ) : slices.length === 0 ? (
          <Group gap="xs" className="py-6">
            <IconChartPie size={16} className="text-text-muted" />
            <Text size="sm" className="text-text-muted">
              {measure === 'minutes'
                ? 'No confirmed time is logged against tickets in this scope yet.'
                : measure === 'points'
                  ? 'No pointed tickets have been started in this scope yet.'
                  : 'No tickets have been started in this scope yet.'}
            </Text>
          </Group>
        ) : (
          <div className="grid grid-cols-1 items-center gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
            <div className="relative h-64">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={slices}
                    dataKey="value"
                    nameKey="name"
                    innerRadius="58%"
                    outerRadius="92%"
                    paddingAngle={slices.length > 1 ? 1 : 0}
                    stroke="var(--color-surface-secondary)"
                    strokeWidth={2}
                    isAnimationActive={false}
                    onMouseEnter={(_: unknown, i: number) => setHovered(slices[i]?.key ?? null)}
                    onMouseLeave={() => setHovered(null)}
                  >
                    {slices.map((s) => (
                      <Cell
                        key={s.key}
                        fill={s.color}
                        fillOpacity={hovered && hovered !== s.key ? 0.35 : 1}
                      />
                    ))}
                  </Pie>
                </PieChart>
              </ResponsiveContainer>
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-12 text-center">
                <Text className="text-2xl font-bold text-text-primary">
                  {formatValue(measure, focus?.value ?? total)}
                </Text>
                <Text size="xs" className="truncate text-text-muted" maw="100%">
                  {focus ? focus.name : unitFor(measure, total)}
                </Text>
              </div>
            </div>

            <Stack gap={4}>
              {slices.map((s) => {
                const pct = total > 0 ? Math.round((s.value / total) * 100) : 0;
                return (
                  <UnstyledButton
                    key={s.key}
                    onMouseEnter={() => setHovered(s.key)}
                    onMouseLeave={() => setHovered(null)}
                    onFocus={() => setHovered(s.key)}
                    onBlur={() => setHovered(null)}
                    className={`flex items-center gap-3 rounded-md px-2 py-1.5 transition-colors ${
                      hovered === s.key ? 'bg-surface-hover' : ''
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: s.color }}
                    />
                    <Text size="sm" className="min-w-0 flex-1 truncate text-text-primary">
                      {s.name}
                    </Text>
                    <Text size="xs" className="shrink-0 text-text-muted">
                      {measure === 'minutes'
                        ? s.timedTickets == null
                          ? ''
                          : `${s.timedTickets} ${s.timedTickets === 1 ? 'ticket' : 'tickets'}`
                        : s.minutes > 0
                          ? formatMinutes(Math.round(s.minutes))
                          : ''}
                    </Text>
                    <Text size="sm" fw={500} className="w-14 shrink-0 text-right text-text-secondary">
                      {formatValue(measure, s.value)}
                    </Text>
                    <Text size="sm" fw={600} className="w-10 shrink-0 text-right text-text-primary">
                      {pct}%
                    </Text>
                  </UnstyledButton>
                );
              })}
              {breakdown && breakdown.multiTaggedTickets > 0 && (
                <Text size="xs" className="mt-2 px-2 text-text-muted">
                  {breakdown.multiTaggedTickets}{' '}
                  {breakdown.multiTaggedTickets === 1 ? 'ticket has' : 'tickets have'} more
                  than one {dimension === 'labels' ? 'label' : 'Pillar'}; each is split
                  evenly between them.
                </Text>
              )}
            </Stack>
          </div>
        )}
      </Panel>
    </Stack>
  );
}
