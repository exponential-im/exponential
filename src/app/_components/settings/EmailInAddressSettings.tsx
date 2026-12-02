"use client";

import { ActionIcon, Button, CopyButton, Group, Skeleton, Stack, Text, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { api } from "~/trpc/react";

interface EmailInAddressSettingsProps {
  workspaceId: string;
  /** Set for a project's address; omitted for the workspace's own. */
  projectId?: string | null;
}

/**
 * A workspace's or project's Email-in address (D-0111): show it, copy it, and
 * for those who may manage it, create, rotate or delete it. Forwarding or CCing
 * an email to it files the email as a Page here and replies with a link.
 */
export function EmailInAddressSettings({ workspaceId, projectId }: EmailInAddressSettingsProps) {
  const scope = { workspaceId, projectId: projectId ?? null };
  const utils = api.useUtils();
  const query = api.emailIn.get.useQuery(scope);

  const onDone = () => void utils.emailIn.get.invalidate(scope);
  const onError = (error: { message: string }) =>
    notifications.show({ color: "red", title: "Email address", message: error.message });

  const createMutation = api.emailIn.create.useMutation({ onSuccess: onDone, onError });
  const rotateMutation = api.emailIn.rotate.useMutation({
    onSuccess: () => {
      onDone();
      notifications.show({
        title: "New address",
        message: "The old address no longer works. Mail sent to it is dropped.",
      });
    },
    onError,
  });
  const removeMutation = api.emailIn.remove.useMutation({ onSuccess: onDone, onError });

  if (query.isLoading) return <Skeleton height={36} />;
  if (query.error) {
    return (
      <Text size="sm" className="text-text-muted">
        {query.error.message}
      </Text>
    );
  }

  const view = query.data;
  if (!view) return null;
  const where = projectId ? "this project" : "this workspace";
  const help = (
    <Text size="xs" className="text-text-muted">
      Forward or CC an email here to file it in {where}, attachments included. Only mail from a
      member of the workspace is accepted, and you get a reply with a link.
    </Text>
  );

  if (!view.address) {
    return (
      <Stack gap="xs">
        <Group justify="space-between">
          <Text size="sm" className="text-text-muted">
            No email address yet.
          </Text>
          {view.canManage && (
            <Button
              variant="light"
              size="xs"
              onClick={() => createMutation.mutate(scope)}
              loading={createMutation.isPending}
            >
              Create address
            </Button>
          )}
        </Group>
        {help}
      </Stack>
    );
  }

  const email = view.address.email;
  const confirm = (title: string, body: string, label: string, onConfirm: () => void) =>
    modals.openConfirmModal({
      title,
      children: <Text size="sm">{body}</Text>,
      labels: { confirm: label, cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm,
    });

  return (
    <Stack gap="xs">
      <Group justify="space-between" wrap="nowrap">
        <Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
          <Text size="sm" ff="monospace" className="text-text-primary" truncate>
            {email}
          </Text>
          <CopyButton value={email}>
            {({ copied, copy }) => (
              <Tooltip label={copied ? "Copied" : "Copy address"} withArrow>
                <ActionIcon variant="subtle" size="sm" onClick={copy} aria-label="Copy address">
                  {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                </ActionIcon>
              </Tooltip>
            )}
          </CopyButton>
        </Group>
        {view.canManage && (
          <Group gap="xs" wrap="nowrap">
            <Button
              variant="light"
              size="xs"
              loading={rotateMutation.isPending}
              onClick={() =>
                confirm(
                  "Rotate address?",
                  "You get a new address, and the current one stops working at once.",
                  "Rotate",
                  () => rotateMutation.mutate(scope),
                )
              }
            >
              Rotate
            </Button>
            <Button
              variant="subtle"
              size="xs"
              color="red"
              loading={removeMutation.isPending}
              onClick={() =>
                confirm(
                  "Delete address?",
                  "Mail sent to it will be dropped. Pages already filed from it stay.",
                  "Delete",
                  () => removeMutation.mutate(scope),
                )
              }
            >
              Delete
            </Button>
          </Group>
        )}
      </Group>
      {help}
    </Stack>
  );
}
