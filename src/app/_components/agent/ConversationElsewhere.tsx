import { Button } from "@mantine/core";
import { IconPlus } from "@tabler/icons-react";

/**
 * What the composer becomes when a local agent on another device has this
 * conversation (ADR-0091 §6): the CLI's session is there, so it goes on there.
 */
export function ConversationElsewhere({
  deviceName,
  onNewThread,
}: {
  /** Null when the device's key is gone, for example after it was revoked. */
  deviceName: string | null;
  onNewThread: () => void;
}) {
  return (
    <div
      role="note"
      className="flex flex-shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border-primary bg-surface-primary p-4"
    >
      <div className="min-w-0 text-sm">
        <p className="text-text-primary">Continue on {deviceName ?? "the other device"}</p>
        <p className="text-text-muted">This conversation runs on that device. You can read it here.</p>
      </div>
      <Button variant="default" size="xs" leftSection={<IconPlus size={14} />} onClick={onNewThread}>
        New thread
      </Button>
    </div>
  );
}
