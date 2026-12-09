'use client';

import { useCallback, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { keepPreviousData } from '@tanstack/react-query';
import { Card, Group, Select, Stack, Text } from '@mantine/core';
import { IconBug, IconTag } from '@tabler/icons-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  Legend,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '~/trpc/react';
import { Panel } from '~/app/_components/ui';
import { StatCard } from './StatCard';
import { useMachineFiledFilter } from './MachineFiledSwitch';

const OPENED_COLOR = 'var(--accent-okr)';
const CLOSED_COLOR = 'var(--accent-crm)';
const LABEL_PARAM = 'bugLabel';
const ALL_BUGS = '';

/**
 * The Bug flow label pick, kept in the URL (`?bugLabel=<tag id>`) like the
 * member filter, so a copied link opens on the same label. No param means
 * all bugs.
 */
function useBugLabel(): [string | null, (labelId: string | null) => void] {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const labelId = searchParams.get(LABEL_PARAM) ?? null;

  const setLabelId = useCallback(
    (next: string | null) => {
      const params = new URLSearchParams(searchParams.toString());
      if (next) params.set(LABEL_PARAM, next);
      else params.delete(LABEL_PARAM);
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [searchParams, router, pathname],
  );

  return [labelId, setLabelId];
}

/**
 * Bug flow: does the team keep up with its bugs? Open bugs now, and bugs
 * opened against bugs closed per week over the trailing 12 weeks, for tickets
 * of type BUG. The arithmetic is `bugFlow.ts`; see ADR-0047.
 */
export function BugFlowSection({
  workspaceId,
  memberIds,
}: {
  workspaceId: string | null;
  memberIds: string[];
}) {
  const [excludeMachineFiled] = useMachineFiledFilter();
  const [labelId, setLabelId] = useBugLabel();
  const { data, isLoading } = api.sprintAnalytics.getBugFlow.useQuery(
    {
      workspaceId: workspaceId ?? '',
      memberIds: memberIds.length > 0 ? memberIds : undefined,
      excludeMachineFiled,
      labelId: labelId ?? undefined,
    },
    { enabled: !!workspaceId, placeholderData: keepPreviousData },
  );

  // Labels only: Pillars are tags too, but they are not a way to sort bugs.
  const { data: tags } = api.tag.list.useQuery(
    { workspaceId: workspaceId ?? undefined },
    { enabled: !!workspaceId },
  );
  const labelOptions = useMemo(
    () => [
      { value: ALL_BUGS, label: 'All bugs' },
      ...(tags && "allTags" in tags ? tags.allTags : [])
        .filter((t) => t.category !== 'pillar' && !t.archivedAt)
        .map((t) => ({ value: t.id, label: t.name })),
    ],
    [tags],
  );

  const chartData = useMemo(
    () =>
      (data?.weekly ?? []).map((w) => ({
        week: `${formatWeek(new Date(w.weekStart))}${w.partial ? '*' : ''}`,
        opened: w.opened,
        closed: w.closed,
        partial: w.partial,
        beforeLabel: w.beforeLabel,
      })),
    [data],
  );

  const header = (subtitle: string) => (
    <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
      <div>
        <Text fw={600} size="lg" className="text-text-primary">
          Bug flow
        </Text>
        <Text size="sm" className="text-text-secondary">
          {subtitle}
        </Text>
      </div>
      <Select
        size="xs"
        w={200}
        aria-label="Narrow Bug flow to one label"
        leftSection={<IconTag size={14} />}
        data={labelOptions}
        value={labelId ?? ALL_BUGS}
        onChange={(v) => setLabelId(v ? v : null)}
        allowDeselect={false}
        searchable
        data-testid="bug-flow-label"
      />
    </Group>
  );

  if (isLoading || !workspaceId || !data) {
    return (
      <Card
        withBorder
        radius="md"
        className="border-border-primary bg-surface-secondary"
      >
        <div className="animate-pulse space-y-3">
          <div className="h-4 w-1/4 rounded bg-surface-hover" />
          <div className="h-40 rounded bg-surface-hover" />
        </div>
      </Card>
    );
  }

  const scope = `${
    excludeMachineFiled ? 'tickets of type Bug that a person filed' : 'every ticket of type Bug'
  }${data.label ? `, labelled ${data.label.name}` : ''}`;
  const label = data.label;
  const labelCreated = label ? formatDay(new Date(label.createdAt)) : null;
  const beforeLabelWeeks = chartData.filter((w) => w.beforeLabel);

  if (data.totalBugs === 0) {
    return (
      <Stack gap="md" data-testid="bug-flow">
        {header(`Last ${data.weeks} weeks, ${scope}`)}
        <Card
          withBorder
          radius="md"
          className="border-border-primary bg-surface-secondary"
        >
          <Stack gap="xs" align="center" className="py-8 text-center">
            <IconBug size={28} className="text-text-muted" />
            <Text fw={500} className="text-text-primary">
              No bugs to show
            </Text>
            <Text size="sm" className="text-text-secondary">
              {label
                ? `No ticket of type Bug has the label ${label.name}${
                    memberIds.length > 0 ? ' and matches the member filter' : ''
                  }.`
                : memberIds.length > 0 || excludeMachineFiled
                  ? 'No ticket of type Bug matches the member filter and the machine-filed switch.'
                  : 'This workspace has no ticket of type Bug yet.'}
            </Text>
          </Stack>
        </Card>
      </Stack>
    );
  }

  return (
    <Stack gap="md" data-testid="bug-flow">
      {header(`Last ${data.weeks} weeks, ${scope}`)}

      <StatCard
        icon={<IconBug size={16} className="text-text-muted" />}
        label="Open bugs"
        value={String(data.openNow)}
        valueSuffix="open now"
        hint={`${data.openedInWindow} opened and ${data.closedInWindow} closed in the last ${data.weeks} weeks · a bug is open until it is Done, Deployed or Archived`}
      />

      {label && (
        <Text size="xs" className="text-text-muted" data-testid="bug-flow-label-note">
          The label {label.name} was created on {labelCreated}. A label has no date for when it
          was put on a bug, so the weeks before it and the week it was created in are shaded:
          their low counts are the label starting, not fewer bugs.
        </Text>
      )}

      <Card
        withBorder
        radius="md"
        className="border-border-primary bg-surface-secondary"
      >
        <Stack gap="md">
          <Group gap="xs">
            <IconBug size={16} className="text-text-muted" />
            <Text size="sm" fw={500} className="text-text-secondary">
              Opened and closed per week
            </Text>
            <Text size="xs" className="text-text-muted">
              (oldest → newest)
            </Text>
          </Group>

          {data.openedInWindow === 0 && data.closedInWindow === 0 ? (
            <Text size="sm" className="text-text-muted">
              No bug was opened or closed in the last {data.weeks} weeks.
            </Text>
          ) : (
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={chartData} margin={{ top: 16, right: 8, bottom: 8, left: -8 }}>
                <CartesianGrid
                  strokeDasharray="2 2"
                  stroke="var(--color-border-secondary)"
                  vertical={false}
                />
                <XAxis
                  dataKey="week"
                  stroke="var(--color-text-muted)"
                  fontSize={11}
                  interval="preserveStartEnd"
                  minTickGap={8}
                />
                <YAxis
                  stroke="var(--color-text-muted)"
                  fontSize={11}
                  allowDecimals={false}
                />
                {beforeLabelWeeks.length > 0 && (
                  <ReferenceArea
                    x1={beforeLabelWeeks[0]!.week}
                    x2={beforeLabelWeeks[beforeLabelWeeks.length - 1]!.week}
                    fill="var(--color-surface-hover)"
                    fillOpacity={0.6}
                    ifOverflow="extendDomain"
                    label={{
                      value: 'Before the label',
                      position: 'insideTop',
                      fontSize: 10,
                      fill: 'var(--color-text-muted)',
                    }}
                  />
                )}
                <Tooltip
                  cursor={{ fill: 'var(--color-surface-hover)' }}
                  content={({
                    active,
                    payload,
                  }: {
                    active?: boolean;
                    payload?: Array<{ payload: (typeof chartData)[number] }>;
                  }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0]?.payload;
                    if (!row) return null;
                    return (
                      <Panel variant="elevated" radius="md" padding="sm">
                        <Text size="xs" fw={600} className="mb-1 text-text-primary">
                          Week of {row.week.replace('*', '')}
                          {row.partial ? ' (not over yet)' : ''}
                          {row.beforeLabel ? ' (starts before the label)' : ''}
                        </Text>
                        <Text size="xs" className="text-text-secondary">
                          {row.opened} opened · {row.closed} closed
                        </Text>
                      </Panel>
                    );
                  }}
                />
                <Legend
                  iconType="square"
                  iconSize={10}
                  wrapperStyle={{ fontSize: 12, color: 'var(--color-text-muted)' }}
                />
                <Bar
                  dataKey="opened"
                  name="Opened"
                  fill={OPENED_COLOR}
                  radius={[3, 3, 0, 0]}
                  isAnimationActive={false}
                >
                  <LabelList
                    dataKey="opened"
                    position="top"
                    fontSize={10}
                    fill="var(--color-text-muted)"
                    formatter={hideZero}
                  />
                </Bar>
                <Bar
                  dataKey="closed"
                  name="Closed"
                  fill={CLOSED_COLOR}
                  radius={[3, 3, 0, 0]}
                  isAnimationActive={false}
                >
                  <LabelList
                    dataKey="closed"
                    position="top"
                    fontSize={10}
                    fill="var(--color-text-muted)"
                    formatter={hideZero}
                  />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}

          <Text size="xs" className="text-text-muted">
            * The last week ends today, so it is not over yet. Opened is the
            day the bug was created. Closed is the day it last moved to Done,
            Deployed or Archived; a reopened bug counts once, at its later
            close.
            {data.closedByFallback > 0 &&
              ` ${data.closedByFallback} of the closed ${
                data.closedByFallback === 1 ? 'bugs has' : 'bugs have'
              } no status event and ${
                data.closedByFallback === 1 ? 'is' : 'are'
              } dated by the completion date or the last save instead.`}
          </Text>
        </Stack>
      </Card>
    </Stack>
  );
}

/** A printed 0 over every empty week is noise; the axis already says zero. */
function hideZero(value: unknown): string {
  return typeof value === 'number' && value > 0 ? String(value) : '';
}

function formatDay(d: Date): string {
  return d.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function formatWeek(d: Date): string {
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
}
