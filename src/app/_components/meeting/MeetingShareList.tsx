"use client";

import { useMemo } from "react";
import { Skeleton, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useSession } from "next-auth/react";
import { api } from "~/trpc/react";
import {
  ShareList,
  ShareListLabel,
  shareMemberOptions,
} from "~/app/_components/sharing/ShareList";

/** Said under the restrict switch: a meeting's attendees lose access too. */
export const MEETING_RESTRICT_DESCRIPTION =
  "Only you and the people listed can see it. Workspace admins and other participants can't, and the meeting's project doesn't grant access.";

interface MeetingShareListProps {
  meetingId: string;
}

/**
 * The Share list for a Meeting: the shared {@link ShareList} (ADR-0092) fed
 * from `transcription.sharing`, which mirrors the meeting access resolver.
 * The server enforces every rule the controls reflect — anyone who can edit
 * may add people, only the owner restricts, and a non-owner changes only the
 * grants they added.
 */
export function MeetingShareList({ meetingId }: MeetingShareListProps) {
  const utils = api.useUtils();
  const { data: session } = useSession();
  const { data: sharing, isError } = api.transcription.sharing.useQuery({ id: meetingId });
  const { data: detail } = api.transcription.getDetail.useQuery(
    { id: meetingId },
    { enabled: sharing?.canShare ?? false },
  );
  const workspaceId = detail?.workspaceId ?? null;
  const { data: members = [] } = api.workspace.listMembers.useQuery(
    { workspaceId: workspaceId ?? "" },
    { enabled: (sharing?.canShare ?? false) && workspaceId !== null },
  );

  const refresh = () => {
    void utils.transcription.sharing.invalidate({ id: meetingId });
    void utils.transcription.getDetail.invalidate({ id: meetingId });
    void utils.transcription.getMeetingCards.invalidate();
    void utils.transcription.getAllTranscriptions.invalidate();
  };
  const onError = (title: string) => (error: { message: string }) =>
    notifications.show({ color: "red", title, message: error.message });

  const setInviteOnly = api.transcription.setInviteOnly.useMutation({
    onSuccess: refresh,
    onError: onError("Could not change sharing"),
  });
  const invite = api.transcription.invite.useMutation({
    onSuccess: ({ unchanged }) => {
      refresh();
      if (unchanged > 0) {
        notifications.show({
          color: "gray",
          title: "Some roles left as they were",
          message: "Only the meeting's owner can change people someone else added.",
        });
      }
    },
    onError: onError("Could not share"),
  });
  const updateInvite = api.transcription.updateInvite.useMutation({
    onSuccess: refresh,
    onError: onError("Could not change role"),
  });
  const removeInvite = api.transcription.removeInvite.useMutation({
    onSuccess: refresh,
    onError: onError("Could not remove"),
  });

  const memberOptions = useMemo(
    () =>
      shareMemberOptions(members, [
        sharing?.ownerId,
        session?.user.id,
        ...(sharing?.invitees ?? []).map((person) => person.id),
      ]),
    [members, sharing, session?.user.id],
  );

  if (isError) {
    return (
      <Stack gap={6}>
        <ShareListLabel noun="meeting" />
        <Text size="xs" className="text-text-muted">
          Couldn&apos;t load who can see this meeting.
        </Text>
      </Stack>
    );
  }
  if (!sharing) {
    return (
      <Stack gap={6}>
        <ShareListLabel noun="meeting" />
        <Skeleton height={36} radius="sm" />
      </Stack>
    );
  }

  return (
    <ShareList
      noun="meeting"
      testIdPrefix="meeting"
      audience={sharing.audience}
      grantees={sharing.invitees}
      canShare={sharing.canShare}
      canManage={sharing.canManage}
      restrictBlockedReason={
        sharing.shareable
          ? sharing.inviteOnlyBlockedReason
          : "Move this meeting to a workspace to share or restrict it."
      }
      restrictDescription={MEETING_RESTRICT_DESCRIPTION}
      memberOptions={memberOptions}
      onAdd={(userIds, role) => invite.mutateAsync({ id: meetingId, userIds, role })}
      onRoleChange={(userId, role) => updateInvite.mutate({ id: meetingId, userId, role })}
      onRemove={(userId) => removeInvite.mutate({ id: meetingId, userId })}
      onRestrictChange={(inviteOnly) => setInviteOnly.mutate({ id: meetingId, inviteOnly })}
      isAdding={invite.isPending}
      isRestricting={setInviteOnly.isPending}
    />
  );
}
