'use client';

import { Checkbox, Tooltip } from '@mantine/core';
import { IconRobotFace } from '@tabler/icons-react';
import { initialsOf } from './activityRow';

export interface PeopleFilterAgent {
  id: string;
  name: string;
  count: number;
}

export interface PeopleFilterPerson {
  id: string;
  name: string | null;
  image: string | null;
  ownCount: number;
  totalCount: number;
  agents: PeopleFilterAgent[];
}

interface PeopleFilterProps {
  people: PeopleFilterPerson[];
  /** Selected person or agent id; `null` shows everyone. */
  value: string | null;
  onChange: (id: string | null) => void;
  /** Agents get their own avatar instead of counting under their owner. */
  splitAgents: boolean;
  onSplitAgentsChange: (split: boolean) => void;
  windowDays: number;
}

/** "James Farrell" → "James"; the full name stays in the tooltip. */
function firstNameOf(name: string | null): string {
  return name?.trim().split(/\s+/)[0] ?? 'Someone';
}

function eventsLabel(count: number, windowDays: number): string {
  if (count === 0) return `nothing in the last ${windowDays} days`;
  return `${count} ${count === 1 ? 'event' : 'events'} in the last ${windowDays} days`;
}

interface PersonChipProps {
  id: string;
  label: string;
  tooltip: string;
  count: number;
  image?: string | null;
  initials: string;
  isAgent?: boolean;
  active: boolean;
  onSelect: (id: string) => void;
}

function PersonChip({
  id,
  label,
  tooltip,
  count,
  image = null,
  initials,
  isAgent = false,
  active,
  onSelect,
}: PersonChipProps) {
  return (
    <Tooltip label={tooltip} withArrow openDelay={250}>
      <button
        type="button"
        role="tab"
        aria-selected={active}
        aria-label={`${label}, ${tooltip}`}
        data-active={active}
        data-idle={count === 0}
        className="wsa-people__chip"
        onClick={() => onSelect(id)}
      >
        <span className="wsa-people__avatar" data-agent={isAgent} aria-hidden="true">
          {isAgent ? (
            <IconRobotFace size={13} stroke={1.8} />
          ) : image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={image} alt="" />
          ) : (
            initials
          )}
        </span>
        <span className="wsa-people__name">{label}</span>
        {count > 0 ? <span className="wsa-people__count">{count}</span> : null}
      </button>
    </Tooltip>
  );
}

/**
 * Who-did-it filter for the workspace activity page: one chip per teammate
 * (face, first name, events this week), busiest first. By default an agent's
 * work counts under the person who owns it; "Show agents separately" gives each
 * agent its own chip. State is owned by the parent and kept in the URL.
 */
export function PeopleFilter({
  people,
  value,
  onChange,
  splitAgents,
  onSplitAgentsChange,
  windowDays,
}: PeopleFilterProps) {
  const hasAgents = people.some((person) => person.agents.length > 0);
  // Selecting the active chip again clears the filter.
  const select = (id: string) => onChange(value === id ? null : id);

  return (
    <div className="wsa-people">
      <div className="wsa-people__chips" role="tablist" aria-label="Filter by who did it">
        <button
          type="button"
          role="tab"
          aria-selected={value === null}
          data-active={value === null}
          className="wsa-people__chip wsa-people__chip--all"
          onClick={() => onChange(null)}
        >
          Everyone
        </button>
        {people.flatMap((person) => {
          const count = splitAgents ? person.ownCount : person.totalCount;
          const fullName = person.name ?? 'Someone';
          const chips = [
            <PersonChip
              key={person.id}
              id={person.id}
              label={firstNameOf(person.name)}
              tooltip={`${fullName}: ${eventsLabel(count, windowDays)}`}
              count={count}
              image={person.image}
              initials={initialsOf(person.name)}
              active={value === person.id}
              onSelect={select}
            />,
          ];
          if (splitAgents) {
            for (const agent of person.agents) {
              chips.push(
                <PersonChip
                  key={agent.id}
                  id={agent.id}
                  label={agent.name}
                  tooltip={`${agent.name}, ${fullName}'s agent: ${eventsLabel(agent.count, windowDays)}`}
                  count={agent.count}
                  initials=""
                  isAgent
                  active={value === agent.id}
                  onSelect={select}
                />,
              );
            }
          }
          return chips;
        })}
      </div>
      {hasAgents ? (
        <Checkbox
          size="xs"
          className="wsa-people__split"
          label="Show agents separately"
          checked={splitAgents}
          onChange={(event) => onSplitAgentsChange(event.currentTarget.checked)}
        />
      ) : null}
    </div>
  );
}
