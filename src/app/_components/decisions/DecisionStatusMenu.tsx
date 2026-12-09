"use client";

import { useState } from "react";
import { Badge, Button, Group, Menu, Modal, Select, Stack, Text, UnstyledButton } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconArrowsExchange,
  IconBan,
  IconCheck,
  IconChevronDown,
  IconQuestionMark,
  IconRotate,
} from "@tabler/icons-react";
import { api } from "~/trpc/react";
import { useDecisionCache } from "./useDecisionCache";

/**
 * Lifecycle controls for one confirmed decision (ADR-0060): accept,
 * propose, reopen as a question, supersede (choose the successor) or
 * deprecate. There is deliberately no delete — confirmed decisions leave
 * the log only by being superseded or deprecated.
 */

type DecisionStatus = "OPEN" | "PROPOSED" | "ACCEPTED" | "SUPERSEDED" | "DEPRECATED";

interface DecisionStatusMenuProps {
  workspaceId: string;
  decision: { id: string; label: string; status: DecisionStatus };
  /** Button text; "Change status" by default, "Decide" inline on an agenda. */
  targetLabel?: string;
  size?: "xs" | "compact-xs";
  /** Called after a status change lands, with the new status. */
  onChanged?: (status: DecisionStatus) => void;
  /**
   * Why the decision cannot be accepted yet ("Waiting on Ana"), while a
   * required approver has not approved (ADR-0090). Disables "Mark accepted"
   * and shows the reason under it. The server refuses the same move.
   */
  acceptBlockedReason?: string | null;
  /**
   * Open the menu from the decision's status badge instead of a button, so
   * the status changes where it is shown (ticket 1049).
   */
  badge?: { label: string; color: string };
}

export function DecisionStatusMenu({ workspaceId, decision, targetLabel = "Change status", size = "xs", onChanged, acceptBlockedReason = null, badge }: DecisionStatusMenuProps) {
  const utils = api.useUtils();
  const cache = useDecisionCache();
  const [supersedeOpen, setSupersedeOpen] = useState(false);
  const [successorId, setSuccessorId] = useState<string | null>(null);

  // Optimistic: the badge moves at once and moves back if the server refuses.
  // The server still decides: accepting is refused while a required approver
  // has not approved (ADR-0090), and the refusal rolls the badge back.
  const setStatus = api.decision.setStatus.useMutation({
    onMutate: async (input) => {
      const snap = await cache.snapshot();
      cache.patch(decision.id, { status: input.status });
      return { snap };
    },
    onSettled: () => {
      // By workspace, not by decision: the page may hold this row under its
      // id or its `D-0344` label, and a successor's page changes too.
      // Accepting, reopening and approvals change more than the status.
      void utils.decision.get.invalidate({ workspaceId });
    },
    onSuccess: (updated) => {
      void utils.decision.list.invalidate();
      void utils.decision.listEvents.invalidate();
      void utils.decision.listForMeeting.invalidate();
      // A status change may have enqueued a room post (ADR-0075); the detail page's
      // "Posted to" line polls while it is pending.
      void utils.decision.outboundPosts.invalidate({ workspaceId });
      setSupersedeOpen(false);
      setSuccessorId(null);
      onChanged?.(updated.status);
    },
    onError: (error, _input, context) => {
      cache.restore(context?.snap);
      notifications.show({
        title: "Couldn't change the status",
        message: error.message,
        color: "red",
      });
    },
  });

  // Candidates for "superseded by": every other confirmed decision the
  // caller may read. Loaded only while the picker is open.
  const { data: candidates } = api.decision.list.useQuery(
    { workspaceId },
    { enabled: supersedeOpen },
  );
  const options = (candidates ?? [])
    .filter((d) => d.id !== decision.id)
    .map((d) => ({ value: d.id, label: `${d.label} — ${d.statement}` }));

  const move = (status: DecisionStatus) =>
    setStatus.mutate({ workspaceId, decisionId: decision.id, status });

  return (
    <>
      <Menu position="bottom-end" width={240} withinPortal>
        <Menu.Target>
          {badge ? (
            <UnstyledButton aria-label={`Status: ${badge.label}. Change status`}>
              <Badge
                variant="light"
                color={badge.color}
                rightSection={<IconChevronDown size={11} />}
                className="cursor-pointer"
              >
                {badge.label}
              </Badge>
            </UnstyledButton>
          ) : (
            <Button
              variant="default"
              size={size}
              rightSection={<IconChevronDown size={13} />}
              loading={setStatus.isPending}
            >
              {targetLabel}
            </Button>
          )}
        </Menu.Target>
        <Menu.Dropdown>
          {decision.status !== "ACCEPTED" ? (
            <Menu.Item
              leftSection={<IconCheck size={14} />}
              onClick={() => move("ACCEPTED")}
              disabled={!!acceptBlockedReason}
            >
              Mark accepted
              {acceptBlockedReason ? (
                <Text size="xs" className="text-text-muted">
                  {acceptBlockedReason}
                </Text>
              ) : null}
            </Menu.Item>
          ) : null}
          {decision.status !== "PROPOSED" ? (
            <Menu.Item leftSection={<IconRotate size={14} />} onClick={() => move("PROPOSED")}>
              Mark proposed
            </Menu.Item>
          ) : null}
          {decision.status !== "OPEN" ? (
            <Menu.Item
              leftSection={<IconQuestionMark size={14} />}
              onClick={() => move("OPEN")}
            >
              Reopen as a question
            </Menu.Item>
          ) : null}
          <Menu.Divider />
          <Menu.Item
            leftSection={<IconArrowsExchange size={14} />}
            onClick={() => setSupersedeOpen(true)}
          >
            Superseded by…
          </Menu.Item>
          {decision.status !== "DEPRECATED" ? (
            <Menu.Item
              color="red"
              leftSection={<IconBan size={14} />}
              onClick={() => move("DEPRECATED")}
            >
              Deprecate
            </Menu.Item>
          ) : null}
        </Menu.Dropdown>
      </Menu>

      <Modal
        opened={supersedeOpen}
        onClose={() => setSupersedeOpen(false)}
        title={`Supersede ${decision.label}`}
        centered
      >
        <Stack gap="md">
          <Text size="sm" className="text-text-secondary">
            Choose the decision that replaces this one. {decision.label} stays in the log,
            marked superseded and linked forward.
          </Text>
          <Select
            label="Superseded by"
            placeholder={options.length === 0 ? "No other decisions yet" : "Pick a decision"}
            data={options}
            value={successorId}
            onChange={setSuccessorId}
            searchable
            nothingFoundMessage="No match"
            disabled={options.length === 0}
          />
          <Group justify="flex-end" gap="xs">
            <Button
              variant="subtle"
              color="gray"
              onClick={() => setSupersedeOpen(false)}
              disabled={setStatus.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() =>
                successorId &&
                setStatus.mutate({
                  workspaceId,
                  decisionId: decision.id,
                  status: "SUPERSEDED",
                  supersededById: successorId,
                })
              }
              disabled={!successorId}
              loading={setStatus.isPending}
            >
              Mark superseded
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
