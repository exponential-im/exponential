"use client";

import { useMemo } from "react";
import { Button, Group, Skeleton, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useSession } from "next-auth/react";
import { IconWorld } from "@tabler/icons-react";
import { api } from "~/trpc/react";
import { MeetingProjectPicker } from "~/app/_components/meeting/MeetingProjectPicker";
import { usePageProjectPlacement } from "~/app/_components/pages/PageProjectPicker";
import {
  ShareList,
  ShareListLabel,
  shareMemberOptions,
} from "~/app/_components/sharing/ShareList";

interface PageShareListProps {
  pageId: string;
  workspaceId: string;
}

/**
 * The Share popover's list for a Page (ADR-0080): the shared
 * {@link ShareList} (ADR-0092) fed from `page.sharing`, plus the two things
 * only a page has: moving it to another project ("Change…") and "Apply to
 * sub-pages".
 *
 * Everything comes from `page.sharing`, which mirrors the page access
 * resolver; the server enforces every rule the controls reflect — anyone who
 * can edit may add people, only the owner restricts, and a non-owner changes
 * only the grants they added (`canChange`).
 */
export function PageShareList({ pageId, workspaceId }: PageShareListProps) {
  const utils = api.useUtils();
  const { data: session } = useSession();
  const { data: sharing, isError } = api.page.sharing.useQuery({ id: pageId });
  const canShare = sharing?.canShare ?? false;
  const { data: members = [] } = api.workspace.listMembers.useQuery(
    { workspaceId },
    { enabled: canShare },
  );
  const placement = usePageProjectPlacement(pageId, workspaceId);

  const refresh = () => {
    void utils.page.sharing.invalidate({ id: pageId });
    void utils.page.audience.invalidate({ id: pageId });
    void utils.page.get.invalidate({ id: pageId });
    void utils.page.list.invalidate();
    void utils.page.tree.invalidate();
  };
  const onError = (title: string) => (error: { message: string }) =>
    notifications.show({ color: "red", title, message: error.message });

  const setInviteOnly = api.page.setInviteOnly.useMutation({
    onSuccess: refresh,
    onError: onError("Could not change sharing"),
  });
  const invite = api.page.invite.useMutation({
    onSuccess: ({ unchanged }) => {
      refresh();
      if (unchanged > 0) {
        notifications.show({
          color: "gray",
          title: "Some roles left as they were",
          message: "Only the page's owner can change people someone else added.",
        });
      }
    },
    onError: onError("Could not share"),
  });
  const updateInvite = api.page.updateInvite.useMutation({
    onSuccess: refresh,
    onError: onError("Could not change role"),
  });
  const removeInvite = api.page.removeInvite.useMutation({
    onSuccess: refresh,
    onError: onError("Could not remove"),
  });
  const applyToSubpages = api.page.applySharingToSubpages.useMutation({
    onSuccess: ({ shared, restricted, skipped }) => {
      refresh();
      const parts = [
        shared > 0 ? `shared ${shared}` : null,
        restricted > 0 ? `restricted ${restricted}` : null,
      ].filter((part): part is string => part !== null);
      notifications.show({
        color: "teal",
        title: parts.length > 0 ? `Sub-pages: ${parts.join(", ")}` : "No sub-pages changed",
        message:
          skipped > 0
            ? `${skipped} skipped — pages you can't share or restrict.`
            : "This page's people can see them too.",
      });
    },
    onError: onError("Could not update sub-pages"),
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
        <ShareListLabel noun="page" />
        <Text size="xs" className="text-text-muted">
          Couldn&apos;t load who can see this page.
        </Text>
      </Stack>
    );
  }
  if (!sharing) {
    return (
      <Stack gap={6}>
        <ShareListLabel noun="page" />
        <Skeleton height={36} radius="sm" />
      </Stack>
    );
  }

  const { audience, isInviteOnly } = sharing;

  return (
    <ShareList
      noun="page"
      testIdPrefix="page"
      audience={audience}
      grantees={sharing.invitees}
      canShare={canShare}
      canManage={sharing.canManage}
      restrictBlockedReason={sharing.inviteOnlyBlockedReason}
      memberOptions={memberOptions}
      onAdd={(userIds, role) => invite.mutateAsync({ id: pageId, userIds, role })}
      onRoleChange={(userId, role) => updateInvite.mutate({ id: pageId, userId, role })}
      onRemove={(userId) => removeInvite.mutate({ id: pageId, userId })}
      onRestrictChange={(inviteOnly) => setInviteOnly.mutate({ id: pageId, inviteOnly })}
      isAdding={invite.isPending}
      isRestricting={setInviteOnly.isPending}
      placementAction={
        // On a restricted page the project grants nothing, so moving it
        // doesn't change who can see it — no "Change…" there.
        canShare && !isInviteOnly ? (
          <MeetingProjectPicker
            projects={placement.options}
            value={audience.project?.id ?? null}
            onChange={(projectId) =>
              placement.move(projectId, audience.project?.id ?? null)
            }
            noneLabel="No project (everyone in the workspace)"
            allowNone={placement.canDetach}
            loading={placement.isLoading}
            onOpen={placement.loadOptions}
            withinPortal={false}
          >
            {() => (
              <Button
                variant="subtle"
                size="compact-xs"
                loading={placement.isPending}
                data-testid="page-audience-change"
              >
                Change…
              </Button>
            )}
          </MeetingProjectPicker>
        ) : null
      }
      audienceFooter={
        // Publishing overrides everything above, so say so — readers never
        // see the Publish switch that would otherwise tell them.
        audience.isPublishedToWeb ? (
          <Group gap={6} wrap="nowrap" data-testid="page-audience-published">
            <IconWorld size={14} className="shrink-0 text-text-secondary" />
            <Text size="xs" className="text-text-secondary">
              Also published to the web: anyone with the link can view it.
            </Text>
          </Group>
        ) : null
      }
      footer={
        sharing.subpagesToApply > 0 ? (
          <Button
            size="xs"
            variant="subtle"
            loading={applyToSubpages.isPending}
            onClick={() => applyToSubpages.mutate({ id: pageId })}
            data-testid="page-apply-subpages"
          >
            Also share {sharing.subpagesToApply} sub-page
            {sharing.subpagesToApply === 1 ? "" : "s"} this way
          </Button>
        ) : null
      }
    />
  );
}
