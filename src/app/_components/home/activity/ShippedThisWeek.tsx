'use client';

import { ActionIcon, Skeleton, Tooltip } from '@mantine/core';
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconGitMerge,
  IconRocket,
  IconTarget,
  IconTicket,
  type Icon as TablerIcon,
} from '@tabler/icons-react';
import Link from 'next/link';
import { useState } from 'react';
import { Panel } from '~/app/_components/ui';
import { useWorkspace } from '~/providers/WorkspaceProvider';
import { api } from '~/trpc/react';
import { initialsOf } from './activityRow';
import { useWeekPager } from './WeekPager';

/** Items shown before "Show all". */
const COLLAPSED_ITEMS = 6;

type ShippedKind = 'pr' | 'ticket' | 'action' | 'project' | 'goal' | 'feature';

const KIND_ICON: Record<ShippedKind, TablerIcon> = {
  pr: IconGitMerge,
  ticket: IconTicket,
  action: IconCheck,
  project: IconTarget,
  goal: IconTarget,
  feature: IconRocket,
};

const KIND_LABEL: Record<ShippedKind, string> = {
  pr: 'Pull request merged',
  ticket: 'Ticket done',
  action: 'Action completed',
  project: 'Project completed',
  goal: 'Goal completed',
  feature: 'Feature live',
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "3 PRs merged · 5 tickets done", leaving out whatever is zero. */
function shippedLine(person: {
  prsMerged: number;
  ticketsDone: number;
  actionsDone: number;
  totalCount: number;
}): string {
  const parts = [
    person.prsMerged > 0 ? plural(person.prsMerged, 'PR merged', 'PRs merged') : null,
    person.ticketsDone > 0 ? plural(person.ticketsDone, 'ticket done', 'tickets done') : null,
    person.actionsDone > 0 ? plural(person.actionsDone, 'action done', 'actions done') : null,
  ].filter((part): part is string => part !== null);
  if (parts.length > 0) return parts.join(' · ');
  return person.totalCount > 0
    ? `${plural(person.totalCount, 'update', 'updates')}, nothing finished yet`
    : 'Nothing recorded';
}

interface ShippedThisWeekProps {
  /** The person the feed below is filtered to, to mark their card. */
  selectedPersonId?: string | null;
  /** Builds the link that filters the feed to one person. */
  personHref: (personId: string) => string;
}

/**
 * Top of the workspace activity page: what the team finished in a week —
 * merged pull requests, tickets done, completed actions and milestones — and
 * each teammate's share of it. Pages back a week at a time. A teammate's card
 * filters the feed below to them.
 */
export function ShippedThisWeek({ selectedPersonId = null, personHref }: ShippedThisWeekProps) {
  const { workspaceId, workspaceSlug } = useWorkspace();
  const pager = useWeekPager();
  const [showAll, setShowAll] = useState(false);

  const { data, isLoading, isError, refetch } = api.workspace.getWeekShipped.useQuery(
    { workspaceId: workspaceId ?? '', ...pager.weekInput },
    { enabled: !!workspaceId },
  );

  const totals = data?.totals;
  const stats: Array<{ label: string; value: number }> = totals
    ? [
        { label: 'PRs merged', value: totals.prsMerged },
        { label: 'Tickets done', value: totals.ticketsDone },
        { label: 'Actions completed', value: totals.actionsDone },
        { label: 'Milestones', value: totals.milestones },
      ]
    : [];
  const items = data?.items ?? [];
  const visible = showAll ? items : items.slice(0, COLLAPSED_ITEMS);
  // Teammates with nothing at all this week are left off the cards.
  const people = (data?.people ?? []).filter((person) => person.totalCount > 0);

  return (
    <Panel
      as="section"
      variant="plain"
      radius="xl"
      padding="none"
      className="wsa-card wsa-shipped"
      aria-label="Shipped this week"
      data-testid="shipped-this-week"
    >
      <div className="wsa-card__head">
        <h2 className="wsa-card__title">
          <IconRocket size={14} stroke={1.8} />
          {pager.isCurrentWeek ? 'Shipped this week' : 'Shipped'}
        </h2>
        <div className="wsa-digest__pager">
          <Tooltip label="Previous week" withArrow position="top">
            <ActionIcon
              size="sm"
              variant="subtle"
              color="gray"
              aria-label="Previous week"
              onClick={() => {
                setShowAll(false);
                pager.goPrevWeek();
              }}
            >
              <IconChevronLeft size={15} stroke={1.8} />
            </ActionIcon>
          </Tooltip>
          <span className="wsa-digest__pager-label">{pager.label}</span>
          <Tooltip
            label={pager.isCurrentWeek ? 'No future weeks' : 'Next week'}
            withArrow
            position="top"
          >
            <ActionIcon
              size="sm"
              variant="subtle"
              color="gray"
              aria-label="Next week"
              disabled={pager.isCurrentWeek}
              onClick={() => {
                setShowAll(false);
                pager.goNextWeek();
              }}
            >
              <IconChevronRight size={15} stroke={1.8} />
            </ActionIcon>
          </Tooltip>
        </div>
      </div>

      {isError ? (
        // A failed read must not look like loading forever.
        <p className="wsa-feed__empty" role="alert">
          Couldn&apos;t load what shipped.{' '}
          <button type="button" className="wsa-feed__footer-btn" onClick={() => void refetch()}>
            Try again
          </button>
        </p>
      ) : isLoading || !data ? (
        <Skeleton height={140} />
      ) : (
        <>
          <dl className="wsa-shipped__stats">
            {stats.map((stat) => (
              <div key={stat.label} className="wsa-shipped__stat" data-zero={stat.value === 0}>
                <dd className="wsa-shipped__stat-val">{stat.value}</dd>
                <dt className="wsa-shipped__stat-lbl">{stat.label}</dt>
              </div>
            ))}
          </dl>

          {items.length === 0 ? (
            <p className="wsa-feed__empty">
              Nothing recorded as shipped {pager.isCurrentWeek ? 'yet this week' : 'in this week'}.
              Merged pull requests, tickets moved to Done and completed actions show up here.
            </p>
          ) : (
            <ul className="wsa-shipped__list">
              {visible.map((item) => {
                const Icon = KIND_ICON[item.kind];
                const href =
                  item.url ?? (workspaceSlug && item.path ? `/w/${workspaceSlug}${item.path}` : null);
                return (
                  <li key={item.id} className="wsa-shipped__item">
                    <span
                      className="wsa-shipped__kind"
                      data-kind={item.kind}
                      title={KIND_LABEL[item.kind]}
                    >
                      <Icon size={13} stroke={1.8} aria-hidden="true" />
                      <span className="sr-only">{KIND_LABEL[item.kind]}:</span>
                    </span>
                    <span className="wsa-shipped__title">
                      {href && item.url ? (
                        <a href={href} target="_blank" rel="noopener noreferrer">
                          {item.title}
                        </a>
                      ) : href ? (
                        <Link href={href}>{item.title}</Link>
                      ) : (
                        item.title
                      )}
                    </span>
                    <span className="wsa-shipped__by">
                      {item.person?.name ?? item.context ?? ''}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {items.length > COLLAPSED_ITEMS ? (
            <button
              type="button"
              className="wsa-feed__footer-btn"
              aria-expanded={showAll}
              onClick={() => setShowAll((open) => !open)}
            >
              {showAll ? 'Show fewer' : `Show all ${items.length}`}
            </button>
          ) : null}

          {people.length > 0 ? (
            <div className="wsa-shipped__people" aria-label="By teammate">
              {people.map((person) => (
                <Panel
                  key={person.id}
                  as={Link}
                  href={personHref(person.id)}
                  scroll={false}
                  variant="muted"
                  radius="lg"
                  padding="sm"
                  interactive
                  className="wsa-shipped__person"
                  data-active={selectedPersonId === person.id}
                  aria-current={selectedPersonId === person.id ? 'true' : undefined}
                >
                  <span className="wsa-feed__avatar" aria-hidden="true">
                    {person.image ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={person.image} alt="" />
                    ) : (
                      initialsOf(person.name)
                    )}
                  </span>
                  <span className="wsa-shipped__person-body">
                    <span className="wsa-shipped__person-name">{person.name ?? 'Someone'}</span>
                    <span className="wsa-shipped__person-line">{shippedLine(person)}</span>
                  </span>
                </Panel>
              ))}
            </div>
          ) : null}
        </>
      )}
    </Panel>
  );
}
