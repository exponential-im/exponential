"use client";

import { Switch, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { api } from "~/trpc/react";

/**
 * The person's auto-confirm opt-in (ADR-0088). A setting for all of their
 * time, so it lives in the /time header on both views, not in one day.
 */
export function AutoConfirmToggle() {
  const utils = api.useUtils();
  const { data } = api.timeEntry.getAutoConfirm.useQuery();
  const setAutoConfirm = api.timeEntry.setAutoConfirm.useMutation({
    onSuccess: async () => {
      await utils.timeEntry.getAutoConfirm.invalidate();
    },
    onError: (err) => {
      notifications.show({ title: "Could not save", message: err.message, color: "red" });
    },
  });

  return (
    <Tooltip
      label="Worklog time placed on a Ticket or Project with high confidence is confirmed for you once it has sat untouched for 48 hours."
      multiline
      w={260}
      withArrow
    >
      <Switch
        size="sm"
        label="Auto-confirm after 48h"
        checked={data?.enabled ?? false}
        disabled={!data || setAutoConfirm.isPending}
        onChange={(e) => setAutoConfirm.mutate({ enabled: e.currentTarget.checked })}
        data-testid="auto-confirm-toggle"
      />
    </Tooltip>
  );
}
