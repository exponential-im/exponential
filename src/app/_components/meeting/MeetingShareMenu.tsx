"use client";

import { Button, Divider, Popover, Stack } from "@mantine/core";
import { IconLink, IconLock, IconShare } from "@tabler/icons-react";
import { MeetingShareList } from "~/app/_components/meeting/MeetingShareList";

interface MeetingShareMenuProps {
  meetingId: string;
  /** Restricted to its owner and the people it is shared with (ADR-0092). */
  isRestricted: boolean;
  onCopyLink: () => void;
}

/**
 * The "Share" popover on the Meeting page: who can see the meeting and the
 * people it is shared with ({@link MeetingShareList}), then Copy link. The
 * same list as the Page editor's Share popover.
 */
export function MeetingShareMenu({ meetingId, isRestricted, onCopyLink }: MeetingShareMenuProps) {
  return (
    <Popover width={360} position="bottom-end" shadow="md">
      <Popover.Target>
        <button className="mp-btn" data-testid="meeting-share-button">
          {isRestricted ? <IconLock size={14} /> : <IconShare size={14} />}{" "}
          {isRestricted ? "Restricted" : "Share"}
        </button>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap="sm">
          <MeetingShareList meetingId={meetingId} />
          <Divider />
          <Button
            variant="subtle"
            color="gray"
            size="xs"
            leftSection={<IconLink size={14} />}
            onClick={onCopyLink}
            className="self-start"
          >
            Copy link
          </Button>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}
