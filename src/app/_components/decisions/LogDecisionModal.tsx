"use client";

import { decisionPath } from "~/lib/decision-label";
import { useEffect, useState } from "react";
import { DecisionTitleInput } from "~/app/_components/decisions/DecisionTitleInput";
import {
  ActionIcon,
  Button,
  Chip,
  Group,
  Modal,
  MultiSelect,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import { DateInput } from "@mantine/dates";
import { notifications } from "@mantine/notifications";
import { IconQuote, IconX } from "@tabler/icons-react";
import Link from "next/link";
import { MarkdownInput } from "~/app/_components/shared/MarkdownInput";
import {
  LinkedActionsPanel,
  type LinkedAction,
} from "~/app/_components/shared/LinkedActionsPanel";
import { formatEvidenceTime, type DecisionEvidenceTurn } from "~/lib/decision-evidence";
import { api } from "~/trpc/react";
import {
  participantDisplayName,
  participantEmail,
} from "~/lib/meetings/participantIdentity";

/**
 * "Log a decision" — the manual create path (ADR-0060). Opened from a
 * meeting's summary tab (pre-filled with the meeting date, its participants
 * as deciders and any transcript turns marked "Use as evidence") or from
 * the Decision Log with no meeting context. Zoe's tool takes the same
 * service seam; this modal is the human end of it.
 */

type CreatableStatus = "ACCEPTED" | "PROPOSED" | "OPEN";

export interface LogDecisionMeetingContext {
  id: string;
  meetingDate: Date | null;
  participants: Array<{
    id: string;
    name: string | null;
    email: string;
    userId: string | null;
  }>;
}

interface LogDecisionModalProps {
  opened: boolean;
  onClose: () => void;
  workspaceId: string;
  /** For the "View" link in the success notification; null hides it. */
  workspaceSlug: string | null;
  meeting?: LogDecisionMeetingContext;
  /** Product scope for a decision logged from the product lens. */
  productId?: string | null;
  evidence?: DecisionEvidenceTurn[];
  onRemoveEvidence?: (turnIndex: number) => void;
  onCreated?: (decision: { id: string; label: string }) => void;
}

export function LogDecisionModal({
  opened,
  onClose,
  workspaceId,
  workspaceSlug,
  meeting,
  productId = null,
  evidence = [],
  onRemoveEvidence,
  onCreated,
}: LogDecisionModalProps) {
  const utils = api.useUtils();
  const [title, setTitle] = useState("");
  const [statement, setStatement] = useState("");
  const [body, setBody] = useState("");
  const [status, setStatus] = useState<CreatableStatus>("ACCEPTED");
  const [decidedAt, setDecidedAt] = useState<Date | null>(null);
  const [deciderIds, setDeciderIds] = useState<string[]>([]);
  // "Implemented by" actions are staged as ids until the decision exists —
  // `decision.create` writes the links in the same transaction. An action
  // created from the picker is a real action from that moment, so closing
  // the modal leaves it behind unlinked rather than deleting it.
  const [actionIds, setActionIds] = useState<string[]>([]);
  // Required approvers (ADR-0090), as `user:<id>` / `position:<id>` keys.
  const [approverKeys, setApproverKeys] = useState<string[]>([]);

  // Reset to the meeting's defaults each time the modal opens: the date the
  // meeting happened and everyone who was in the room.
  useEffect(() => {
    if (!opened) return;
    setTitle("");
    setStatement("");
    setBody("");
    setStatus("ACCEPTED");
    setDecidedAt(meeting?.meetingDate ?? new Date());
    setDeciderIds(meeting?.participants.map((p) => p.id) ?? []);
    setActionIds([]);
    setApproverKeys([]);
  }, [opened, meeting]);

  // Who can be named: the workspace's people, and its Positions.
  const { data: members } = api.workspace.listMembers.useQuery({ workspaceId }, { enabled: opened });
  const { data: positionData } = api.position.list.useQuery({ workspaceId }, { enabled: opened });
  const approverOptions = [
    {
      group: "People",
      items: (members ?? [])
        // An agent account cannot approve, so it is never offered.
        .filter((member) => !member.isAgent)
        .map((member) => ({ value: `user:${member.id}`, label: member.name ?? member.email ?? "Unknown" })),
    },
    {
      group: "Positions",
      items: (positionData?.positions ?? []).map((position) => ({
        value: `position:${position.id}`,
        label: position.title,
      })),
    },
  ].filter((group) => group.items.length > 0);
  const hasApprovers = approverKeys.length > 0;

  const { data: stagedActions, refetch: refetchActions } = api.action.getByIds.useQuery(
    { ids: actionIds },
    { enabled: opened && actionIds.length > 0 },
  );
  // Keep the rows in the order they were linked, not the order the DB
  // happened to return them in.
  const linkedActions: LinkedAction[] = actionIds
    .map((id) => (stagedActions ?? []).find((a) => a.id === id))
    .filter((a): a is NonNullable<typeof a> => Boolean(a));

  const create = api.decision.create.useMutation({
    onSuccess: (decision) => {
      void utils.decision.list.invalidate();
      if (meeting) {
        void utils.decision.listForMeeting.invalidate({ transcriptionSessionId: meeting.id });
      }
      notifications.show({
        title: `${decision.label} logged`,
        message: workspaceSlug ? (
          <Link href={decisionPath(workspaceSlug, decision.label)}>
            View in the Decision Log
          </Link>
        ) : (
          decision.statement
        ),
        color: "green",
      });
      onCreated?.({ id: decision.id, label: decision.label });
      onClose();
    },
    onError: (error) =>
      notifications.show({
        title: "Couldn't log the decision",
        message: error.message,
        color: "red",
      }),
  });

  const canSubmit = statement.trim().length > 0 && !create.isPending;

  function submit() {
    if (!canSubmit) return;
    const deciders = meeting
      ? meeting.participants
          .filter((p) => deciderIds.includes(p.id))
          .map((p) => ({
            userId: p.userId,
            name: participantDisplayName(p),
            // A transcript-only speaker's `email` is an identity sentinel,
            // not an address — sending it fails `decision.create`'s email
            // validation and rejects the whole decision.
            email: participantEmail(p),
          }))
      : undefined;
    create.mutate({
      workspaceId,
      title: title.trim() ? title.trim() : null,
      statement: statement.trim(),
      body: body.trim() ? body : null,
      status,
      decidedAt,
      transcriptionSessionId: meeting?.id ?? null,
      productId,
      deciders,
      evidence: meeting ? evidence : undefined,
      actionIds: actionIds.length > 0 ? actionIds : undefined,
      approvers: hasApprovers
        ? approverKeys.map((key) => {
            const id = key.slice(key.indexOf(":") + 1);
            return key.startsWith("position:") ? { positionId: id } : { userId: id };
          })
        : undefined,
    });
  }

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="Log a decision"
      size="lg"
      centered
      closeOnClickOutside={false}
    >
      <Stack gap="md">
        <DecisionTitleInput value={title} onChange={setTitle} onSubmitShortcut={submit} autoFocus />
        <TextInput
          label="Decision"
          description="One sentence: what changes for the product or its users."
          placeholder="One line: what was decided"
          value={statement}
          onChange={(e) => setStatement(e.currentTarget.value)}
          required
          maxLength={500}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
          }}
        />

        <Group gap="md" align="flex-end" wrap="wrap">
          <div>
            <Text size="sm" fw={500} mb={4}>
              Status
            </Text>
            <SegmentedControl
              size="xs"
              value={status}
              onChange={(v) => setStatus(v as CreatableStatus)}
              data={[
                // Approvers accept it by approving, so it cannot start accepted.
                { value: "ACCEPTED", label: "Accepted", disabled: hasApprovers },
                { value: "PROPOSED", label: "Proposed" },
                { value: "OPEN", label: "Open question" },
              ]}
            />
          </div>
          <DateInput
            label="Decided"
            size="xs"
            value={decidedAt}
            onChange={(v) => setDecidedAt(v ? new Date(v) : null)}
            valueFormat="DD MMM YYYY"
            clearable
            w={160}
          />
        </Group>

        {approverOptions.length > 0 ? (
          <MultiSelect
            label="Required approvers"
            description={
              hasApprovers
                ? "It starts as proposed and is accepted when they have all approved."
                : "Optional. People or Positions who must approve before this can be accepted."
            }
            placeholder={hasApprovers ? undefined : "Nobody"}
            data={approverOptions}
            value={approverKeys}
            onChange={(keys) => {
              setApproverKeys(keys);
              // A decision with approvers cannot start accepted.
              if (keys.length > 0 && status === "ACCEPTED") setStatus("PROPOSED");
            }}
            searchable
            clearable
            size="xs"
            nothingFoundMessage="No match"
          />
        ) : null}

        {meeting && meeting.participants.length > 0 ? (
          <div>
            <Text size="sm" fw={500} mb={6}>
              Deciders
            </Text>
            <Chip.Group multiple value={deciderIds} onChange={setDeciderIds}>
              <Group gap={6}>
                {meeting.participants.map((p) => (
                  <Chip key={p.id} value={p.id} size="xs" variant="light">
                    {participantDisplayName(p)}
                  </Chip>
                ))}
              </Group>
            </Chip.Group>
          </div>
        ) : null}

        {meeting ? (
          <div>
            <Group gap={6} mb={6}>
              <IconQuote size={13} className="text-text-muted" />
              <Text size="sm" fw={500}>
                Evidence
              </Text>
              <Text size="xs" className="text-text-muted">
                {evidence.length === 0
                  ? "none — mark transcript turns with “Use as evidence”"
                  : `${evidence.length} transcript ${evidence.length === 1 ? "turn" : "turns"}`}
              </Text>
            </Group>
            {evidence.length > 0 ? (
              <Stack gap={4}>
                {[...evidence]
                  .sort((a, b) => a.turnIndex - b.turnIndex)
                  .map((turn) => {
                    const time = formatEvidenceTime(turn.startTime);
                    return (
                      <Group
                        key={turn.turnIndex}
                        gap="xs"
                        wrap="nowrap"
                        align="flex-start"
                        className="rounded-md bg-surface-secondary px-3 py-2"
                      >
                        <Text size="xs" className="min-w-0 flex-1">
                          <Text span size="xs" fw={600} className="text-text-secondary">
                            {turn.speaker ?? "Unknown"}
                            {time ? ` · ${time}` : ""}
                          </Text>
                          <br />
                          <Text span size="xs" className="text-text-primary" lineClamp={3}>
                            {turn.text}
                          </Text>
                        </Text>
                        {onRemoveEvidence ? (
                          <ActionIcon
                            variant="subtle"
                            color="gray"
                            size="sm"
                            aria-label="Remove evidence"
                            onClick={() => onRemoveEvidence(turn.turnIndex)}
                          >
                            <IconX size={13} />
                          </ActionIcon>
                        ) : null}
                      </Group>
                    );
                  })}
              </Stack>
            ) : null}
          </div>
        ) : null}

        <div>
          <Group gap={6} mb={6}>
            <Text size="sm" fw={500}>
              Actions
            </Text>
            <Text size="xs" className="text-text-muted">
              {linkedActions.length === 0
                ? "what this decision puts in motion"
                : `${linkedActions.length} linked`}
            </Text>
          </Group>
          <LinkedActionsPanel
            actions={linkedActions}
            workspaceId={workspaceId}
            viewName="decision"
            onLink={(actionId) =>
              setActionIds((ids) => (ids.includes(actionId) ? ids : [...ids, actionId]))
            }
            onUnlink={(actionId) => setActionIds((ids) => ids.filter((id) => id !== actionId))}
            onChanged={() => void refetchActions()}
          />
        </div>

        <div>
          <Text size="sm" fw={500} mb={4}>
            Notes
          </Text>
          <MarkdownInput
            value={body}
            onChange={(value) => setBody(value)}
            placeholder={"## Context\n\n## Alternatives considered\n\n## Consequences"}
            minRows={5}
            maxRows={16}
          />
        </div>

        <Group justify="flex-end" gap="xs">
          <Button variant="subtle" color="gray" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button onClick={submit} loading={create.isPending} disabled={!canSubmit}>
            Log decision
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
