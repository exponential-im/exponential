"use client";

import { useMemo } from "react";
import { useSession } from "next-auth/react";
import { api } from "~/trpc/react";
import {
  ShareList,
  shareMemberOptions,
  type ShareAudience,
  type ShareGrantee,
  type ShareRole,
} from "~/app/_components/sharing/ShareList";

/** Who will see a meeting that has not been created yet. */
export interface MeetingVisibilityDraft {
  /** Restricted to the creator and the people in `grants`. */
  isInviteOnly: boolean;
  grants: { userId: string; role: ShareRole }[];
}

export const EMPTY_MEETING_VISIBILITY: MeetingVisibilityDraft = {
  isInviteOnly: false,
  grants: [],
};

interface MeetingVisibilityFieldProps {
  /** The workspace the meeting will sit in; null for a personal meeting. */
  workspaceId: string | null;
  workspaceName: string | null;
  /** The project the meeting will be filed in, if any. */
  project: { name: string; isRestricted: boolean } | null;
  value: MeetingVisibilityDraft;
  onChange: (value: MeetingVisibilityDraft) => void;
  /** Why the meeting can't be restricted, e.g. it records a ceremony. */
  restrictBlockedReason?: string | null;
  /** Load the workspace's members (off while the modal is closed). */
  enabled: boolean;
}

/**
 * "Who can see this meeting" on the Add Meeting modal: the same
 * {@link ShareList} as the Share popover (ADR-0092), fed a draft held by the
 * modal instead of a saved meeting. The draft is sent with the create call,
 * where the server checks it; nothing is written before then.
 *
 * "Only me" is the restrict switch with nobody added.
 */
export function MeetingVisibilityField({
  workspaceId,
  workspaceName,
  project,
  value,
  onChange,
  restrictBlockedReason = null,
  enabled,
}: MeetingVisibilityFieldProps) {
  const { data: session } = useSession();
  const { data: members = [] } = api.workspace.listMembers.useQuery(
    { workspaceId: workspaceId ?? "" },
    { enabled: enabled && workspaceId !== null },
  );
  const me = session?.user;

  const grantees = useMemo<ShareGrantee[]>(() => {
    const byId = new Map(members.map((m) => [m.id, m]));
    return value.grants.map((grant) => {
      const member = byId.get(grant.userId);
      return {
        id: grant.userId,
        name: member?.name ?? null,
        image: member?.image ?? null,
        email: member?.email ?? null,
        role: grant.role,
        isWorkspaceMember: true,
        canChange: true,
      };
    });
  }, [members, value.grants]);

  const memberOptions = useMemo(
    () => shareMemberOptions(members, [me?.id, ...value.grants.map((g) => g.userId)]),
    [members, me?.id, value.grants],
  );

  const audience = useMemo<ShareAudience>(() => {
    const base = {
      workspaceName: workspaceId ? (workspaceName ?? "this workspace") : null,
      project,
      isInviteOnly: value.isInviteOnly,
      isPublicProject: false,
      includesAdminEscapeHatch: false,
    };
    if (value.isInviteOnly) {
      const self = me?.id
        ? [{ id: me.id, name: me.name ?? null, image: me.image ?? null }]
        : [];
      return {
        ...base,
        total: 1 + grantees.length,
        people: [...self, ...grantees.map(({ id, name, image }) => ({ id, name, image }))],
      };
    }
    // A project's audience is decided by the server; only a workspace-wide
    // meeting can be counted here.
    if (!workspaceId || project || members.length === 0) {
      return { ...base, total: null, people: [] };
    }
    return {
      ...base,
      total: members.length,
      people: members.map(({ id, name, image }) => ({ id, name, image })),
    };
  }, [workspaceId, workspaceName, project, value.isInviteOnly, me, grantees, members]);

  const personal = workspaceId === null;

  return (
    <ShareList
      noun="meeting"
      testIdPrefix="new-meeting"
      audience={audience}
      grantees={grantees}
      canShare={!personal}
      canManage={!personal}
      restrictBlockedReason={restrictBlockedReason}
      restrictDescription="Only you and the people you add here can see it; add nobody to keep it to yourself. Workspace admins and other participants can't see it, and its project doesn't grant access."
      memberOptions={memberOptions}
      onAdd={(userIds, role) =>
        onChange({
          ...value,
          grants: [...value.grants, ...userIds.map((userId) => ({ userId, role }))],
        })
      }
      onRoleChange={(userId, role) =>
        onChange({
          ...value,
          grants: value.grants.map((g) => (g.userId === userId ? { ...g, role } : g)),
        })
      }
      onRemove={(userId) =>
        onChange({ ...value, grants: value.grants.filter((g) => g.userId !== userId) })
      }
      onRestrictChange={(isInviteOnly) => onChange({ ...value, isInviteOnly })}
      withinPortal
    />
  );
}
