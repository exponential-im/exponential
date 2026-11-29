'use client';

import { Button, Container, Skeleton, Stack, Text, Title } from '@mantine/core';
import { IconClipboardList } from '@tabler/icons-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useWorkspace } from '~/providers/WorkspaceProvider';
import { api } from '~/trpc/react';
import { ActivityRow, type FeedRowEvent } from './activityRow';
import { SourceSwitcher } from './SourceSwitcher';
import { PeopleFilter } from './PeopleFilter';

import './activity-home.css';
import { Panel } from "~/app/_components/ui";

const PAGE_SIZE = 50;

/**
 * Full paginated activity feed at `/w/[slug]/activity`. Uses the same
 * `workspace.getActivityFeed` reader as the home card but with a larger page
 * size (50) and a Mantine container chrome. Pagination accumulates pages
 * locally via the "Load more" button.
 *
 * A source switcher (ADR-0023) filters by derived Activity source, persisted in
 * `?source=`; changing it resets pagination. Workspace scoping is enforced by
 * the tRPC procedure — events from other workspaces never reach this surface.
 */
export function WorkspaceActivityFullFeed() {
  const { workspace, workspaceId, workspaceSlug, isLoading: workspaceLoading } =
    useWorkspace();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const source = searchParams.get('source') ?? 'all';
  // `?who=` is a person or agent id; the older `?who=mine` still works.
  const who = searchParams.get('who');
  const splitAgents = searchParams.get('agents') === 'split';

  const [cursor, setCursor] = useState<string | null>(null);
  const [accumulated, setAccumulated] = useState<FeedRowEvent[]>([]);

  // Reset pagination whenever the source filter changes — accumulated pages
  // belong to the previous filter.
  useEffect(() => {
    setCursor(null);
    setAccumulated([]);
  }, [source, who, splitAgents]);

  const { data: people } = api.workspace.getActivityPeople.useQuery(
    { workspaceId: workspaceId ?? '' },
    { enabled: !!workspaceId },
  );
  const actorId = who === 'mine' ? (people?.viewerId ?? null) : who;

  const { data, isLoading } = api.workspace.getActivityFeed.useQuery(
    {
      workspaceId: workspaceId ?? '',
      cursor: cursor ?? undefined,
      limit: PAGE_SIZE,
      source,
      actorId: actorId ?? undefined,
      splitAgents,
    },
    // `?who=mine` needs the viewer's id from the people query first.
    { enabled: !!workspaceId && (who !== 'mine' || !!people) },
  );

  const { data: sources } = api.workspace.getActivitySources.useQuery(
    { workspaceId: workspaceId ?? '' },
    { enabled: !!workspaceId },
  );

  // Each filter lives in the URL; its default value is left out of it.
  function setParam(key: string, next: string, defaultValue: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (next === defaultValue) params.delete(key);
    else params.set(key, next);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }
  const setSource = (next: string) => setParam('source', next, 'all');
  const setActor = (next: string | null) => setParam('who', next ?? '', '');
  const setSplitAgents = (split: boolean) => {
    const params = new URLSearchParams(searchParams.toString());
    if (split) params.set('agents', 'split');
    else params.delete('agents');
    // An agent's own chip goes away when agents fold back under their owner.
    const selectedAgent = people?.people.some((person) =>
      person.agents.some((agent) => agent.id === actorId),
    );
    if (!split && selectedAgent) params.delete('who');
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  };

  const selected = actorId
    ? (people?.people
        .flatMap((person) => [person, ...person.agents])
        .find((entry) => entry.id === actorId) ?? null)
    : null;
  const selectedName = selected?.name?.trim().split(/\s+/)[0] ?? null;

  if (workspaceLoading || !workspace) {
    return (
      <Container size="md" className="py-8">
        <Stack gap="md">
          <Skeleton height={48} width="40%" />
          <Skeleton height={300} />
        </Stack>
      </Container>
    );
  }

  const fresh: FeedRowEvent[] = (data?.events ?? []).map((e) => ({
    ...e,
    createdAt: new Date(e.createdAt),
  }));
  const merged = cursor === null ? fresh : [...accumulated, ...fresh];
  const seen = new Set<string>();
  const display = merged.filter((event) => {
    if (seen.has(event.id)) return false;
    seen.add(event.id);
    return true;
  });

  const hasMore = data?.nextCursor != null;
  // An empty page with a cursor is not the end: the reader found nothing the
  // viewer can see in that stretch (private page activity) and older rows
  // remain, so Load more must stay reachable.
  const isEmpty = !isLoading && display.length === 0 && !hasMore;

  return (
    <Container size="md" className="py-8">
      <Stack gap="lg">
        <div>
          <Text size="xs" tt="uppercase" className="text-text-muted" style={{ letterSpacing: '0.08em' }}>
            {workspace.name}
          </Text>
          <Title order={1} className="text-text-primary" mt={4}>
            Activity
          </Title>
          <Text size="sm" className="text-text-secondary" mt={6}>
            What the team has been doing, newest first. Pick a teammate to see
            only their work.
          </Text>
        </div>

        <Panel as="section" variant="plain" radius="xl" padding="none" className="wsa-card">
          <div className="wsa-card__head">
            <h2 className="wsa-card__title">
              <IconClipboardList size={14} stroke={1.8} />
              {!actorId
                ? 'All workspace activity'
                : actorId === people?.viewerId
                  ? 'Your activity'
                  : selectedName
                    ? `${selectedName}\u2019s activity`
                    : 'Activity'}
              {data ? (
                <span className="wsa-card__count">
                  {display.length}
                  {hasMore ? '+' : ''}
                </span>
              ) : null}
            </h2>
          </div>

          {people ? (
            <PeopleFilter
              people={people.people}
              value={actorId}
              onChange={setActor}
              splitAgents={splitAgents}
              onSplitAgentsChange={setSplitAgents}
              windowDays={people.windowDays}
            />
          ) : null}

          <SourceSwitcher
            value={source}
            onChange={setSource}
            hasInternal={sources?.hasInternal ?? false}
            providers={sources?.providers ?? []}
          />

          {isLoading && display.length === 0 ? (
            <Stack gap="sm">
              {[0, 1, 2, 3, 4].map((row) => (
                <div
                  key={row}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '30px minmax(0, 1fr)',
                    gap: 12,
                    alignItems: 'center',
                    padding: '10px 0',
                  }}
                >
                  <Skeleton circle height={30} width={30} />
                  <div>
                    <Skeleton height={14} width="68%" />
                    <Skeleton height={12} mt={6} width="42%" />
                  </div>
                </div>
              ))}
            </Stack>
          ) : isEmpty && actorId ? (
            <p className="wsa-feed__empty">
              Nothing from{' '}
              {actorId === people?.viewerId ? 'you' : (selectedName ?? 'them')}{' '}
              yet{source === 'all' ? '' : ' in this source'}. Anything created,
              updated, completed, or commented on shows up here.
            </p>
          ) : isEmpty ? (
            <p className="wsa-feed__empty">
              No activity yet in <b>{workspace.name}</b>. Events show up here
              when you create, update, complete, or comment on actions and
              tickets. If you&apos;ve been here a while, ask an owner to run
              the activity backfill from workspace settings.
            </p>
          ) : (
            <>
              {display.map((event) => (
                <ActivityRow
                  key={event.id}
                  event={event}
                  workspaceSlug={workspaceSlug ?? undefined}
                  groupAgents={!splitAgents}
                />
              ))}

              {display.length === 0 ? (
                <p className="wsa-feed__empty">
                  Nothing to show from this stretch. Older activity may follow.
                </p>
              ) : null}
              {hasMore ? (
                <div className="wsa-feed__footer">
                  <Button
                    variant="default"
                    size="sm"
                    loading={isLoading}
                    onClick={() => {
                      if (data?.nextCursor) {
                        setAccumulated(display);
                        setCursor(data.nextCursor);
                      }
                    }}
                  >
                    Load more
                  </Button>
                </div>
              ) : display.length > 0 ? (
                <p className="wsa-feed__empty">
                  That&apos;s all of it — {display.length}{' '}
                  {display.length === 1 ? 'event' : 'events'} total.
                </p>
              ) : null}
            </>
          )}
        </Panel>
      </Stack>
    </Container>
  );
}
