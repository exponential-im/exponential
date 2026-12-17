"use client";

import { Alert, Button, Group, Modal, Skeleton, Stack, Text } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconAlertTriangle, IconExternalLink } from "@tabler/icons-react";
import { useState } from "react";
import { api } from "~/trpc/react";
import { matrixRoomPermalink } from "~/lib/matrixPermalink";
import { MatrixRoomPicker, type MatrixRoomChoice } from "./MatrixRoomPicker";

interface MatrixAssistantLinkProps {
  workspaceId: string;
  /** Null links a room to the workspace; a project id saves the room's threads in that project. */
  projectId?: string | null;
}

/** Who reads a thread once it is saved: the privacy text the PRD requires on this screen. */
export function assistantLinkPrivacyText(scopeName: string | null): string {
  const where = scopeName ?? "this workspace";
  return `When someone mentions Zoe in this room, that thread is saved in ${where}, where its members can read it.`;
}

/**
 * The Assistant link of a project or workspace (Matrix room relay, ADR-0094):
 * the one room where a `@zoe` mention goes to the sender's own Assistant,
 * with its answer in the same thread. Without a link the bot leaves the room.
 */
export function MatrixAssistantLink({ workspaceId, projectId = null }: MatrixAssistantLinkProps) {
  const [pickerOpened, { open: openPicker, close: closePicker }] = useDisclosure(false);
  const [chosen, setChosen] = useState<MatrixRoomChoice | null>(null);

  const utils = api.useUtils();
  const serversQuery = api.matrixServer.list.useQuery({ workspaceId });
  const linkQuery = api.matrixRoom.getAssistantLink.useQuery({ workspaceId, projectId });

  function refresh() {
    void utils.matrixRoom.getAssistantLink.invalidate({ workspaceId, projectId });
  }

  const setLink = api.matrixRoom.setAssistantLink.useMutation({
    onSuccess: () => {
      refresh();
      closePicker();
      setChosen(null);
    },
  });
  const disable = api.matrixRoom.disableAssistantLink.useMutation({ onSuccess: refresh });

  if (serversQuery.isLoading || linkQuery.isLoading) {
    return <Skeleton height={40} radius="md" />;
  }

  const serverId = serversQuery.data?.[0]?.id ?? null;
  if (!serverId) {
    return (
      <Text size="sm" className="text-text-muted">
        No Matrix server is registered for this workspace yet.
      </Text>
    );
  }

  const link = linkQuery.data?.link ?? null;
  const privacy = assistantLinkPrivacyText(linkQuery.data?.scopeName ?? null);
  const pending = setLink.isPending || disable.isPending;
  const error = setLink.error ?? disable.error;
  const roomLink = link ? matrixRoomPermalink(link.roomId) : null;

  return (
    <Stack gap="xs">
      {link ? (
        <>
          <Text size="xs" className="text-text-secondary">
            Zoe answers in <span className="text-text-primary">{link.name}</span>.
          </Text>
          <Group gap="xs">
            <Button variant="subtle" size="compact-xs" onClick={openPicker} disabled={pending}>
              Change
            </Button>
            <Button
              variant="subtle"
              size="compact-xs"
              color="red"
              loading={disable.isPending}
              onClick={() => disable.mutate({ workspaceId, projectId })}
            >
              Turn off
            </Button>
            {roomLink && (
              <Button
                component="a"
                href={roomLink}
                target="_blank"
                rel="noopener noreferrer"
                variant="subtle"
                size="compact-xs"
                rightSection={<IconExternalLink size={12} />}
              >
                Open in Matrix
              </Button>
            )}
          </Group>
        </>
      ) : (
        <Button variant="light" size="xs" onClick={openPicker} disabled={pending}>
          Choose a room for Zoe
        </Button>
      )}

      <Text size="xs" className="text-text-muted">
        {privacy} Only people who paired their Matrix account can ask, and each person reaches their own
        Assistant. Encrypted rooms are not supported.
      </Text>

      {error && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>
          {error.message}
        </Alert>
      )}

      <Modal
        opened={pickerOpened}
        onClose={closePicker}
        title="Choose the room where Zoe answers"
        size="lg"
        transitionProps={{ duration: 0 }}
      >
        <Stack gap="md">
          <MatrixRoomPicker
            workspaceId={workspaceId}
            serverId={serverId}
            projectId={projectId}
            canCreateRooms={false}
            selectedRoomId={chosen?.roomId ?? link?.roomId ?? null}
            onSelect={setChosen}
          />
          <Text size="sm" className="text-text-secondary">
            {privacy}
          </Text>
          <Button
            disabled={!chosen}
            loading={setLink.isPending}
            onClick={() => {
              if (!chosen) return;
              setLink.mutate({ workspaceId, projectId, roomId: chosen.roomId, roomName: chosen.name });
            }}
          >
            Let Zoe answer in {chosen?.name ?? "the selected room"}
          </Button>
        </Stack>
      </Modal>
    </Stack>
  );
}
