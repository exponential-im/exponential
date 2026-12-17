"use client";

import { Switch, Text } from "@mantine/core";
import { format } from "date-fns";
import { notifications } from "@mantine/notifications";
import { api } from "~/trpc/react";
import { Panel, Pill } from "./ui";

const WAITING_LABEL: Record<string, string> = {
  DRI: "the DRI",
  ASSISTANT: "the Assistant",
};

/**
 * The project driver on a project's Overview (feature "Project driver"):
 * the switch for the DRI, and the next move, who it waits on and the
 * wake-up date for everyone who can see the project.
 */
export function ProjectDriverPanel({ projectId }: { projectId: string }) {
  const utils = api.useUtils();
  const { data } = api.projectDriver.get.useQuery({ projectId });
  const onDone = {
    onSuccess: () => utils.projectDriver.get.invalidate({ projectId }),
    onError: (error: { message: string }) =>
      notifications.show({ color: "red", title: "Project driver", message: error.message }),
  };
  const enable = api.projectDriver.enable.useMutation(onDone);
  const disable = api.projectDriver.disable.useMutation(onDone);

  if (!data) return null;
  // Nothing to show to someone who is not the DRI while the driver is off.
  if (!data.isDri && !data.enabled) return null;

  const busy = enable.isPending || disable.isPending;
  const waitingOn =
    data.waitingOn === "MEMBER"
      ? data.waitingOnUser?.name ?? "a member"
      : data.waitingOn === "OUTSIDE"
        ? data.waitingOnText ?? "someone outside the workspace"
        : data.waitingOn
          ? WAITING_LABEL[data.waitingOn]
          : null;

  return (
    <Panel variant="muted" padding="md" className="mb-3 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Text size="sm" fw={600}>Project driver</Text>
          <Pill tone={data.enabled ? "brand" : "neutral"} size="xs">
            {data.enabled ? "On" : "Off"}
          </Pill>
        </div>
        {data.isDri && (
          <Switch
            label="Let my Assistant drive this project"
            checked={data.enabled}
            disabled={busy || (!data.enabled && data.whyNot != null)}
            onChange={(event) => {
              if (event.currentTarget.checked) enable.mutate({ projectId });
              else disable.mutate({ projectId });
            }}
          />
        )}
      </div>
      {data.isDri && !data.enabled && data.whyNot && (
        <Text size="xs" c="dimmed">{data.whyNot}</Text>
      )}
      {data.isDri && !data.enabled && data.pausedReason === "dri_changed" && (
        <Text size="xs" c="dimmed">
          The DRI changed, so the driver is off. You can turn it on.
        </Text>
      )}
      {data.enabled && (
        <div className="flex flex-col gap-1">
          <Text size="sm">
            <Text span c="dimmed" size="sm">Next move: </Text>
            {data.nextMove ?? "Set at the next morning check."}
          </Text>
          {waitingOn && (
            <Text size="sm">
              <Text span c="dimmed" size="sm">Waiting on: </Text>
              {waitingOn}
            </Text>
          )}
          {data.wakeUpDate && (
            <Text size="sm">
              <Text span c="dimmed" size="sm">Wake-up date: </Text>
              {format(new Date(data.wakeUpDate), "EEE d MMM yyyy")}
            </Text>
          )}
        </div>
      )}
    </Panel>
  );
}
