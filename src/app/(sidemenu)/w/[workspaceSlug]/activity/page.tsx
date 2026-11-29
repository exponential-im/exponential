'use client';

import { Container, Stack, Text, Title } from '@mantine/core';
import { usePathname, useSearchParams } from 'next/navigation';
import { Heatmap } from '~/app/_components/home/activity/Heatmap';
import { ShippedThisWeek } from '~/app/_components/home/activity/ShippedThisWeek';
import { WeekInReview } from '~/app/_components/home/activity/WeekInReview';
import { WorkspaceActivityFullFeed } from '~/app/_components/home/activity/WorkspaceActivityFullFeed';
import { useWorkspace } from '~/providers/WorkspaceProvider';
// The wsa-week / wsa-heatmap / wsa-analytics rules live here. FullFeed also
// imports it, but this page must not depend on that transitively.
import '~/app/_components/home/activity/activity-home.css';

/**
 * `/w/[workspaceSlug]/activity` — the workspace's activity destination, laid
 * out for someone who was not in the room: what shipped this week and who
 * shipped it, then the full `WorkspaceActivityEvent` history, then the trend
 * charts (week-in-review and the contribution heatmap). Reached from the home
 * page's "Since yesterday" digest line and "All activity" CTAs.
 *
 * The `activity-layout` wrapper is required: the milestone chip's text colour
 * is scoped to it in globals.css. Every other colour is a shared token.
 */
export default function WorkspaceActivityPage() {
  const { workspace } = useWorkspace();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // A teammate's card filters the feed: same `?who=` the feed's chips write.
  const personHref = (personId: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('who', personId);
    return `${pathname}?${params.toString()}#activity-feed`;
  };

  return (
    <div className="activity-layout flex h-full flex-col text-text-primary">
      <Container size="md" className="w-full py-8">
        <Stack gap="lg">
          <div>
            <Text
              size="xs"
              tt="uppercase"
              className="text-text-muted"
              style={{ letterSpacing: '0.08em' }}
            >
              {workspace?.name ?? ''}
            </Text>
            <Title order={1} className="text-text-primary" mt={4}>
              Activity
            </Title>
            <Text size="sm" className="text-text-secondary" mt={6}>
              What the team shipped and what everyone has been working on.
            </Text>
          </div>

          <ShippedThisWeek
            selectedPersonId={searchParams.get('who')}
            personHref={personHref}
          />
          <WorkspaceActivityFullFeed />

          <section className="wsa-analytics" aria-label="Trends">
            <h2 className="wsa-trends__title">Trends</h2>
            <WeekInReview />
            <Heatmap />
          </section>
        </Stack>
      </Container>
    </div>
  );
}
