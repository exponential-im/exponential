"use client";

import { useState, type ReactNode } from "react";
import {
  ActionIcon,
  Avatar,
  Button,
  Group,
  MultiSelect,
  Select,
  Stack,
  Switch,
  Text,
  ThemeIcon,
  Tooltip,
} from "@mantine/core";
import {
  IconBuilding,
  IconFolder,
  IconLock,
  IconUser,
  IconWorld,
  IconX,
} from "@tabler/icons-react";

/** A grant holder's role on a shared item (ADR-0092). */
export type ShareRole = "viewer" | "editor";

export const SHARE_ROLE_OPTIONS: { value: ShareRole; label: string }[] = [
  { value: "viewer", label: "Can view" },
  { value: "editor", label: "Can edit" },
];

function roleLabel(role: ShareRole): string {
  return SHARE_ROLE_OPTIONS.find((o) => o.value === role)?.label ?? role;
}

function isShareRole(value: string | null): value is ShareRole {
  return SHARE_ROLE_OPTIONS.some((o) => o.value === value);
}

/** Avatars shown inline; the rest collapse into a "+N" chip. */
const AVATAR_LIMIT = 6;

/** Who sees the item through where it sits. */
export interface ShareAudience {
  /** Null when the item has no workspace: only its owner sees it. */
  workspaceName: string | null;
  project: { name: string; isRestricted: boolean } | null;
  isInviteOnly: boolean;
  isPublicProject: boolean;
  /** Everyone who can see the item; null when it is not known yet (a draft). */
  total: number | null;
  people: { id: string; name: string | null; image: string | null }[];
  includesAdminEscapeHatch: boolean;
}

/** One person the item is shared with by name. */
export interface ShareGrantee {
  id: string;
  name: string | null;
  image: string | null;
  email: string | null;
  role: ShareRole;
  /** False once they have left the workspace: the grant gives no access. */
  isWorkspaceMember: boolean;
  /** Whether the viewer may change or remove this row. */
  canChange: boolean;
}

export interface ShareListProps {
  /** What is being shared, as the copy names it: "page", "meeting". */
  noun: string;
  /** Prefix for `data-testid`s, e.g. "page" gives `page-share-list`. */
  testIdPrefix: string;
  audience: ShareAudience;
  grantees: ShareGrantee[];
  /** The viewer may add people (anyone who can edit the item). */
  canShare: boolean;
  /** The viewer may restrict the item (its owner). */
  canManage: boolean;
  /** Why the item can't be restricted, when it can't. */
  restrictBlockedReason?: string | null;
  /** Workspace members who can still be added. */
  memberOptions: { value: string; label: string }[];
  /** Add people. Return a promise to keep the picked people on failure. */
  onAdd: (userIds: string[], role: ShareRole) => void | Promise<unknown>;
  onRoleChange: (userId: string, role: ShareRole) => void;
  onRemove: (userId: string) => void;
  onRestrictChange: (restricted: boolean) => void;
  isAdding?: boolean;
  isRestricting?: boolean;
  /** Said under the restrict switch to the person who may flip it. */
  restrictDescription?: string;
  /** A control beside the audience headline, e.g. the page's "Change…". */
  placementAction?: ReactNode;
  /** Extra lines under the audience, e.g. "Also published to the web". */
  audienceFooter?: ReactNode;
  /** Extra controls under the restrict switch. */
  footer?: ReactNode;
  /**
   * Render dropdowns in a portal. Off inside a popover (a portalled dropdown
   * would close it); on inside a modal, whose body would clip them.
   */
  withinPortal?: boolean;
}

/**
 * The one Share list (ADR-0092), used for every shareable item: who can see
 * it through where it sits (workspace, project, or nobody when restricted),
 * the people it is shared with by name and their roles, Add people, and the
 * "Restrict to people listed" switch.
 *
 * Presentational: it holds no data and calls no API. `PageShareList` and
 * `MeetingShareList` feed it from `page.sharing` / `transcription.sharing`;
 * the Add Meeting modal feeds it a draft held in local state. The server
 * enforces every rule the controls reflect.
 */
export function ShareList({
  noun,
  testIdPrefix,
  audience,
  grantees,
  canShare,
  canManage,
  restrictBlockedReason = null,
  memberOptions,
  onAdd,
  onRoleChange,
  onRemove,
  onRestrictChange,
  isAdding = false,
  isRestricting = false,
  restrictDescription,
  placementAction,
  audienceFooter,
  footer,
  withinPortal = false,
}: ShareListProps) {
  const [picked, setPicked] = useState<string[]>([]);
  const [role, setRole] = useState<ShareRole>("viewer");

  const { isInviteOnly } = audience;
  const { headline, detail, icon, note } = describeAudience(audience, noun);
  const extra =
    audience.total === null
      ? 0
      : audience.total - Math.min(audience.people.length, AVATAR_LIMIT);
  const comboboxProps = { withinPortal };

  const add = () => {
    const ids = picked;
    // Keep the picked people when the add fails, so nothing is retyped.
    void Promise.resolve(onAdd(ids, role)).then(
      () => setPicked([]),
      () => undefined,
    );
  };

  return (
    <Stack gap="sm" data-testid={`${testIdPrefix}-share-list`}>
      <Stack gap={6} data-testid={`${testIdPrefix}-audience`}>
        <ShareListLabel noun={noun} />
        <Group justify="space-between" wrap="nowrap" gap="xs">
          <Group gap="xs" wrap="nowrap" className="min-w-0">
            <ThemeIcon variant="light" color="gray" size="lg" radius="md">
              {icon}
            </ThemeIcon>
            <div className="min-w-0">
              <Text size="sm" fw={500} className="truncate" title={headline}>
                {headline}
              </Text>
              {detail ? (
                <Text size="xs" className="text-text-muted">
                  {detail}
                </Text>
              ) : null}
            </div>
          </Group>
          {placementAction}
        </Group>

        {audience.people.length > 0 ? (
          <Tooltip.Group openDelay={200} closeDelay={50}>
            <Avatar.Group spacing="xs">
              {audience.people.slice(0, AVATAR_LIMIT).map((person) => (
                <Tooltip
                  key={person.id}
                  label={person.name ?? "Unnamed user"}
                  withinPortal={withinPortal}
                >
                  <Avatar src={person.image} size={24} radius="xl">
                    {(person.name ?? "?")[0]?.toUpperCase()}
                  </Avatar>
                </Tooltip>
              ))}
              {extra > 0 ? (
                <Avatar size={24} radius="xl">
                  +{extra}
                </Avatar>
              ) : null}
            </Avatar.Group>
          </Tooltip.Group>
        ) : audience.total !== null && audience.total > 0 && !audience.isPublicProject ? (
          // The server withholds names from viewers outside the workspace.
          <Text size="xs" className="text-text-muted">
            Names are visible to workspace members only.
          </Text>
        ) : null}

        {note ? (
          <Text size="xs" className="text-text-muted">
            {note}
          </Text>
        ) : null}

        {audienceFooter}
      </Stack>

      {grantees.length > 0 ? (
        <Stack gap={4} data-testid={`${testIdPrefix}-grantees`}>
          <Text size="xs" fw={500} className="text-text-secondary">
            Shared with
          </Text>
          {grantees.map((person) => (
            <Group key={person.id} gap="xs" wrap="nowrap" justify="space-between">
              <Group gap="xs" wrap="nowrap" className="min-w-0">
                <Avatar src={person.image} size={22} radius="xl">
                  {(person.name ?? "?")[0]?.toUpperCase()}
                </Avatar>
                <div className="min-w-0">
                  <Text size="xs" className="truncate">
                    {person.name ?? person.email ?? "Unnamed user"}
                  </Text>
                  {!person.isWorkspaceMember ? (
                    <Text size="xs" className="text-text-muted">
                      Left the workspace — no access
                    </Text>
                  ) : null}
                </div>
              </Group>
              {person.canChange ? (
                <Group gap={4} wrap="nowrap">
                  <Select
                    size="xs"
                    w={96}
                    aria-label={`Role for ${person.name ?? "this person"}`}
                    data={SHARE_ROLE_OPTIONS}
                    value={person.role}
                    onChange={(value) =>
                      isShareRole(value) && onRoleChange(person.id, value)
                    }
                    allowDeselect={false}
                    comboboxProps={comboboxProps}
                  />
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    size="sm"
                    aria-label={`Remove ${person.name ?? "this person"}`}
                    onClick={() => onRemove(person.id)}
                  >
                    <IconX size={14} />
                  </ActionIcon>
                </Group>
              ) : (
                <Text size="xs" className="shrink-0 text-text-muted">
                  {roleLabel(person.role)}
                </Text>
              )}
            </Group>
          ))}
        </Stack>
      ) : isInviteOnly ? (
        <Text size="xs" className="text-text-muted">
          Nobody else can see this {noun} yet.
        </Text>
      ) : null}

      {canShare ? (
        // One row, so the people dropdown (which opens below the input) never
        // covers the Add button.
        <Group
          gap={6}
          wrap="nowrap"
          align="flex-start"
          data-testid={`${testIdPrefix}-add-people`}
        >
          <MultiSelect
            className="min-w-0 flex-1"
            size="xs"
            placeholder={picked.length ? undefined : "Add people"}
            aria-label="People to share with"
            data={memberOptions}
            value={picked}
            onChange={setPicked}
            searchable
            hidePickedOptions
            nothingFoundMessage="No other workspace members"
            comboboxProps={comboboxProps}
          />
          <Select
            size="xs"
            w={92}
            aria-label="Role for new people"
            data={SHARE_ROLE_OPTIONS}
            value={role}
            onChange={(value) => isShareRole(value) && setRole(value)}
            allowDeselect={false}
            comboboxProps={comboboxProps}
          />
          <Button
            size="xs"
            disabled={picked.length === 0}
            loading={isAdding}
            onClick={add}
            data-testid={`${testIdPrefix}-add-people-submit`}
          >
            Add
          </Button>
        </Group>
      ) : null}

      <Tooltip
        label={restrictBlockedReason}
        disabled={!restrictBlockedReason || isInviteOnly}
        withinPortal={withinPortal}
      >
        <div>
          <Switch
            label="Restrict to people listed"
            description={
              canManage
                ? (restrictDescription ??
                  `Only you and the people listed can see it. Workspace admins can't, and the ${noun}'s project doesn't grant access.`)
                : `Only the ${noun}'s owner can change this.`
            }
            checked={isInviteOnly}
            disabled={
              !canManage || isRestricting || (!isInviteOnly && !!restrictBlockedReason)
            }
            onChange={(e) => onRestrictChange(e.currentTarget.checked)}
            data-testid={`${testIdPrefix}-restrict-switch`}
          />
        </div>
      </Tooltip>

      {footer}
    </Stack>
  );
}

/** The inherited-audience row: who sees the item through where it sits. */
function describeAudience(
  audience: ShareAudience,
  noun: string,
): {
  icon: ReactNode;
  headline: string;
  detail: string | null;
  note: string | null;
} {
  const { project, workspaceName, total } = audience;
  const peopleCount =
    total === null ? null : `${total} ${total === 1 ? "person" : "people"} in all`;
  const withCount = (prefix: string) =>
    peopleCount ? `${prefix} · ${peopleCount}` : prefix;
  if (audience.isInviteOnly) {
    return {
      icon: <IconLock size={16} />,
      headline: "Only people listed",
      detail: withCount("Restricted"),
      note: null,
    };
  }
  if (workspaceName === null) {
    return {
      icon: <IconUser size={16} />,
      headline: "Only you",
      detail: `A personal ${noun} has no workspace to share with.`,
      note: null,
    };
  }
  if (!project) {
    return {
      icon: <IconBuilding size={16} />,
      headline: `Everyone in ${workspaceName}`,
      detail: peopleCount,
      note: null,
    };
  }
  if (audience.isPublicProject) {
    return {
      icon: <IconWorld size={16} />,
      headline: "Anyone signed in",
      detail: `${project.name} is a public project`,
      note: null,
    };
  }
  if (project.isRestricted) {
    return {
      icon: <IconLock size={16} />,
      headline: `Members of ${project.name}`,
      detail: withCount("Restricted project"),
      note: audience.includesAdminEscapeHatch
        ? "Workspace admins can also see restricted projects."
        : null,
    };
  }
  return {
    icon: <IconFolder size={16} />,
    headline: project.name,
    detail: peopleCount,
    note: `This project isn't restricted, so everyone in ${workspaceName} can see this ${noun}.`,
  };
}

/** The list's heading, also shown above its loading and error states. */
export function ShareListLabel({ noun }: { noun: string }) {
  return (
    <Text size="xs" fw={600} className="uppercase tracking-wide text-text-muted">
      Who can see this {noun}
    </Text>
  );
}

/**
 * The workspace members who can still be added: not the owner (who always has
 * access), not the viewer (nobody shares with themselves), and nobody already
 * listed.
 */
export function shareMemberOptions(
  members: { id: string; name: string | null; email: string | null }[],
  exclude: Iterable<string | null | undefined>,
): { value: string; label: string }[] {
  const seen = new Set<string>();
  for (const id of exclude) if (id) seen.add(id);
  return members
    .filter((m) => {
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    })
    .map((m) => ({ value: m.id, label: m.name ?? m.email ?? "Unnamed user" }));
}
