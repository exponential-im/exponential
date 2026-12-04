"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  Avatar,
  Group,
  Loader,
  Progress,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Text,
  Title,
  Tooltip,
} from "@mantine/core";
import { IconChevronRight, IconClock, IconLock } from "@tabler/icons-react";
import { useLocalStorage } from "@mantine/hooks";
import { addDays, format, formatDistanceToNow } from "date-fns";

import { api } from "~/trpc/react";
import { useWorkspace } from "~/providers/WorkspaceProvider";
import { useDocumentTitle } from "~/hooks/useDocumentTitle";
import { Panel, SectionHeader, EmptyState } from "~/app/_components/ui";
import { formatMinutes } from "~/lib/time/rangeBoundaries";
import type { TimeSplitMode } from "~/server/services/timeEntry/dayReport";
import { retryUnlessRefused } from "./retryUnlessRefused";
import {
  WORKSPACE_TIME_RANGES,
  workspaceTimeRange,
  workspaceTimeRangeLabel,
  workspaceTimePersonHref,
  type WorkspaceTimeRangeKey,
} from "~/lib/time/workspaceTimeRange";

/**
 * `/w/<slug>/time`: the team's time for owners and admins. A few headline
 * numbers, then everyone who logged time here in the range, each linking to
 * their `/time` read for this workspace. A person's number is the one their
 * own `/time` shows with this workspace picked: calendar time, each minute
 * counted once (`timeEntry.workspaceReport`).
 */
export function WorkspaceTimeOverview() {
  const { workspace, workspaceId, workspaceSlug, userRole, isLoading: isWorkspaceLoading } =
    useWorkspace();
  const [rangeKey, setRangeKey] = useState<WorkspaceTimeRangeKey>("this-week");
  // Computed once per choice, so the query key is stable between renders.
  const range = useMemo(() => workspaceTimeRange(rangeKey, new Date()), [rangeKey]);
  // First and last day in the browser's zone, as `rangeReport` takes them.
  const timeZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);
  const from = format(range.start, "yyyy-MM-dd");
  const to = format(addDays(range.end, -1), "yyyy-MM-dd");

  // The Time page's overlap split, read from the same key as a person's page
  // (TimePageContent), so a row's number and the page it opens agree.
  const [splitMode] = useLocalStorage<TimeSplitMode>({ key: "time.split.mode", defaultValue: "session" });

  // The section map names `/w/<slug>/time` after `/time` ("Time").
  useDocumentTitle("Team time");
  const canView = userRole === "owner" || userRole === "admin";
  const { data: report, isLoading, error } = api.timeEntry.workspaceReport.useQuery(
    { workspaceId: workspaceId ?? "", from, to, timeZone, split: { mode: splitMode } },
    { enabled: !!workspaceId && canView, retry: retryUnlessRefused },
  );

  if (isWorkspaceLoading || !workspace) {
    return (
      <Group justify="center" p="xl">
        <Loader size="sm" />
      </Group>
    );
  }

  if (!canView) {
    return (
      <div className="p-4">
        <EmptyState
          icon={IconLock}
          title="Team time is for owners and admins"
          message="Ask an owner or admin of this workspace if you need to see the team's time. Your own time is on the Time page."
        />
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-4 md:p-6">
      <Group justify="space-between" align="flex-end" wrap="wrap" gap="sm">
        <div>
          <Title order={2} className="text-text-primary">
            Team time
          </Title>
          <Text size="sm" c="dimmed" mt={4}>
            Everyone&apos;s logged time in {workspace.name}, {workspaceTimeRangeLabel(range)}.
          </Text>
        </div>
        <SegmentedControl
          value={rangeKey}
          onChange={(v) => setRangeKey(v as WorkspaceTimeRangeKey)}
          data={WORKSPACE_TIME_RANGES.map((r) => ({ value: r.key, label: r.label }))}
          size="xs"
          aria-label="Date range"
        />
      </Group>

      {isLoading ? (
        <Group justify="center" p="xl">
          <Loader size="sm" />
        </Group>
      ) : error || !report ? (
        <Panel padding="lg">
          <Text size="sm" c="dimmed" ta="center">
            {error?.message ?? "Could not load the team's time."}
          </Text>
        </Panel>
      ) : (
        <>
          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="md">
            <StatCard
              label="Total time"
              value={formatMinutes(report.minutes)}
              hint="Calendar time: each person's minutes counted once, however many sessions they ran in parallel, split between workspaces the way your Time page is set to."
            />
            <StatCard
              label="People"
              value={`${report.people.length} of ${report.memberCount}`}
              hint="People who logged time in this range, out of everyone in the workspace (and anyone since removed who logged time here)."
            />
            <StatCard
              label="Per person"
              value={formatMinutes(
                report.people.length > 0 ? Math.round(report.minutes / report.people.length) : 0,
              )}
              hint="Total time divided by the people who logged any."
            />
            <StatCard
              label="Awaiting confirmation"
              value={formatMinutes(report.proposedMinutes)}
              hint="Proposed time from daily worklogs that its owner has not confirmed yet. Included in the total."
            />
          </SimpleGrid>

          {report.people.length === 0 ? (
            <EmptyState
              icon={IconClock}
              title="No time logged"
              message="Nobody has logged time in this workspace in this range. Time people track on its actions and tickets shows up here."
            />
          ) : (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
              <div className="lg:col-span-2">
                <SectionHeader
                  title="People"
                  count={report.people.length}
                  action={
                    report.agentRunMinutes > 0 ? (
                      <Tooltip
                        label="Time agents spent running on this workspace's work. Not in the total."
                        multiline
                        w={240}
                        withArrow
                      >
                        <Text size="xs" c="dimmed">
                          + {formatMinutes(report.agentRunMinutes)} agent-run
                        </Text>
                      </Tooltip>
                    ) : undefined
                  }
                />
                <Panel padding="none" className="mt-2 divide-y divide-border-subtle overflow-hidden">
                  {report.people.map((person) => {
                    const displayName = person.name ?? "Unnamed";
                    const share =
                      report.minutes > 0 ? Math.round((person.minutes / report.minutes) * 100) : 0;
                    return (
                      <Link
                        key={person.userId}
                        href={workspaceTimePersonHref(workspaceSlug ?? "", person, range)}
                        className="flex items-center gap-3 px-4 py-3 text-inherit no-underline transition-colors hover:bg-surface-hover"
                        data-testid="workspace-time-person"
                      >
                        <Avatar src={person.image} radius="xl" size="md" alt="">
                          {displayName.charAt(0).toUpperCase()}
                        </Avatar>
                        <Stack gap={4} className="min-w-0 flex-1">
                          <Group justify="space-between" wrap="nowrap" gap="xs">
                            <Text size="sm" fw={500} className="text-text-primary" truncate>
                              {displayName}
                            </Text>
                            <Text size="sm" fw={600} className="font-mono text-text-primary">
                              {formatMinutes(person.minutes)}
                            </Text>
                          </Group>
                          <Progress value={share} size="xs" radius="xl" aria-label={`${share}% of the team's time`} />
                          <Group justify="space-between" wrap="nowrap" gap="xs">
                            <Text size="xs" c="dimmed" truncate>
                              {[
                                `session ${formatMinutes(person.sessionMinutes)}`,
                                person.lastLoggedAt
                                  ? `last ${formatDistanceToNow(new Date(person.lastLoggedAt), { addSuffix: true })}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </Text>
                            <Text size="xs" c="dimmed" className="shrink-0">
                              {person.daysWithProposed > 0
                                ? `${person.daysWithProposed} ${person.daysWithProposed === 1 ? "day" : "days"} to confirm · ${share}%`
                                : `${share}%`}
                            </Text>
                          </Group>
                        </Stack>
                        <IconChevronRight size={16} className="shrink-0 text-text-muted" />
                      </Link>
                    );
                  })}
                </Panel>
              </div>

              <div>
                <SectionHeader title="Where it went" />
                <Panel className="mt-2">
                  {report.projects.length === 0 ? (
                    <Text size="sm" c="dimmed">
                      Nothing to show yet.
                    </Text>
                  ) : (
                    <Stack gap="sm">
                      {report.projects.map((project) => {
                        const share =
                          report.minutes > 0 ? Math.round((project.minutes / report.minutes) * 100) : 0;
                        return (
                          <div key={project.id ?? "none"}>
                            <Group justify="space-between" wrap="nowrap" gap="xs" mb={4}>
                              <Text size="sm" className="text-text-primary" truncate>
                                {project.id ? (project.name ?? "Project") : "No project"}
                              </Text>
                              <Text size="xs" c="dimmed" className="shrink-0 font-mono">
                                {formatMinutes(project.minutes)}
                              </Text>
                            </Group>
                            <Progress value={share} size="xs" radius="xl" aria-label={`${share}% of the team's time`} />
                          </div>
                        );
                      })}
                    </Stack>
                  )}
                </Panel>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const card = (
    <Panel>
      <SectionHeader title={label} size="sm" />
      <Text size="xl" fw={600} mt={4} className="font-mono text-text-primary">
        {value}
      </Text>
    </Panel>
  );
  return hint ? (
    <Tooltip label={hint} multiline w={260} withArrow>
      <div>{card}</div>
    </Tooltip>
  ) : (
    card
  );
}
