"use client";

import { useState } from "react";
import { ActionIcon, Button, Group, Select, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconBriefcase, IconPlus, IconUser, IconX } from "@tabler/icons-react";
import { MarkdownInput } from "~/app/_components/shared/MarkdownInput";
import { MarkdownRenderer } from "~/app/_components/shared/MarkdownRenderer";
import { Panel, Pill, type PillTone } from "~/app/_components/ui";
import { api, type RouterOutputs } from "~/trpc/react";

/**
 * Required approvers on a Decision (ADR-0090): who must approve before it
 * can be accepted, where each of them stands, and the viewer's own Approve
 * button when they are one of them. People with edit access name approvers
 * here while the decision is still undecided; only a workspace admin removes
 * one. Rendered inside
 * `DecisionDetail`, so the full page, the Decision Log peek and the Inbox
 * peek all carry it.
 */

type DecisionDetailData = RouterOutputs["decision"]["get"];
type Approver = DecisionDetailData["approvers"][number];

function statePill(approver: Approver, undecided: boolean): { tone: PillTone; label: string } {
  if (approver.state === "APPROVED") return { tone: "brand", label: "Approved" };
  // A decided decision is waiting on nobody. A row without an approval there
  // means the statement changed after it was accepted.
  if (!undecided) return { tone: "neutral", label: "Not approved" };
  if (approver.blockedReason) return { tone: "warning", label: "Blocked" };
  if (approver.state === "DECLINED") return { tone: "danger", label: "Declined" };
  return { tone: "neutral", label: "Waiting" };
}

function formatDate(value: Date | string): string {
  return new Date(value).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cy". */
export function formatNameList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function DecisionApprovalsPanel({
  workspaceId,
  decision,
}: {
  workspaceId: string;
  decision: Pick<
    DecisionDetailData,
    "id" | "status" | "approvers" | "waitingOn" | "blocked" | "canRespond" | "approvalsLive" | "canEditApprovers" | "canRemoveApprovers"
  >;
}) {
  const utils = api.useUtils();
  const [adding, setAdding] = useState(false);
  // The decline form: closed, or open with the reason being written.
  const [declining, setDeclining] = useState(false);
  const [declineComment, setDeclineComment] = useState("");
  const { approvers, canEditApprovers, canRemoveApprovers } = decision;

  const refresh = async () => {
    await Promise.all([
      utils.decision.get.invalidate({ workspaceId, decisionId: decision.id }),
      utils.decision.outboundPosts.invalidate({ workspaceId, decisionId: decision.id }),
      utils.decision.list.invalidate(),
      utils.inbox.invalidate(),
    ]);
  };
  const onError = (title: string) => (error: { message: string }) =>
    notifications.show({ title, message: error.message, color: "red" });

  const setApprovers = api.decision.setApprovers.useMutation({
    onSuccess: async () => {
      setAdding(false);
      await refresh();
    },
    onError: onError("Couldn't change the approvers"),
  });
  const respond = api.decision.respondToApproval.useMutation({
    onSuccess: async () => {
      setDeclining(false);
      setDeclineComment("");
      await refresh();
    },
    onError: onError("Couldn't record your answer"),
  });

  // Candidates load only once someone opens the picker.
  const { data: members } = api.workspace.listMembers.useQuery({ workspaceId }, { enabled: adding });
  const { data: positionData } = api.position.list.useQuery({ workspaceId }, { enabled: adding });
  const namedUserIds = new Set(approvers.map((approver) => approver.userId));
  const namedPositionIds = new Set(approvers.map((approver) => approver.positionId));
  const personOptions = (members ?? [])
    // An agent account cannot approve, so it is never offered.
    .filter((member) => !member.isAgent && !namedUserIds.has(member.id))
    .map((member) => ({ value: `user:${member.id}`, label: member.name ?? member.email ?? "Unknown" }));
  // A Position is offered even with no holder yet: its row shows as blocked
  // until a person holds it.
  const positionOptions = (positionData?.positions ?? [])
    .filter((position) => !namedPositionIds.has(position.id))
    .map((position) => ({ value: `position:${position.id}`, label: position.title }));
  const pickerData = [
    { group: "People", items: personOptions },
    { group: "Positions", items: positionOptions },
  ].filter((group) => group.items.length > 0);

  if (approvers.length === 0 && !canEditApprovers) return null;

  const picker = adding ? (
    <Select
      aria-label="Add a required approver"
      placeholder="Pick a person or a Position"
      data={pickerData}
      searchable
      autoFocus
      size="xs"
      nothingFoundMessage="No match"
      disabled={setApprovers.isPending}
      onChange={(value) => {
        if (!value) return;
        const [kind, id] = value.split(":");
        if (!id) return;
        setApprovers.mutate({
          workspaceId,
          decisionId: decision.id,
          add: [kind === "position" ? { positionId: id } : { userId: id }],
        });
      }}
      onBlur={() => setAdding(false)}
      w={260}
    />
  ) : (
    <Button
      variant="subtle"
      color="gray"
      size="compact-xs"
      leftSection={<IconPlus size={12} />}
      onClick={() => setAdding(true)}
    >
      {approvers.length === 0 ? "Require an approver" : "Add approver"}
    </Button>
  );

  // No approvers yet: one quiet control, not an empty box on every decision.
  if (approvers.length === 0) {
    return (
      <Group mt="sm" data-testid="decision-approvals">
        {picker}
      </Group>
    );
  }

  const mine = approvers.filter((approver) => approver.isMine);
  const iHaveApproved = mine.length > 0 && mine.every((approver) => approver.state === "APPROVED");
  const iHaveDeclined = mine.some((approver) => approver.state === "DECLINED");
  const outstanding = [...decision.waitingOn, ...decision.blocked];

  return (
    <Panel variant="muted" padding="sm" className="mt-4" data-testid="decision-approvals">
      <Group justify="space-between" align="center" gap="xs" mb={6}>
        <Text size="sm" fw={600}>
          Required approvers
        </Text>
        {outstanding.length > 0 ? (
          <Text size="xs" className="text-text-secondary">
            Waiting on {formatNameList(outstanding)}
          </Text>
        ) : null}
      </Group>

      <Stack gap={6}>
        {approvers.map((approver) => {
          const pill = statePill(approver, decision.status === "OPEN" || decision.status === "PROPOSED");
          return (
            <div key={approver.id} data-testid="decision-approver">
              <Group gap="xs" wrap="nowrap" align="center">
                {approver.kind === "position" ? (
                  <IconBriefcase size={14} className="shrink-0 text-text-muted" aria-label="Position" />
                ) : (
                  <IconUser size={14} className="shrink-0 text-text-muted" />
                )}
                <Text size="sm" className="min-w-0 truncate">
                  {approver.label}
                </Text>
                <Pill tone={pill.tone} size="xs">
                  {pill.label}
                </Pill>
                <Text size="xs" className="min-w-0 flex-1 truncate text-text-muted">
                  {approver.blockedReason && approver.state !== "APPROVED"
                    ? approver.blockedReason
                    : approver.respondedAt
                      ? `${approver.respondedByName && approver.respondedByName !== approver.label ? `${approver.respondedByName} · ` : ""}${formatDate(approver.respondedAt)}`
                      : ""}
                </Text>
                {canRemoveApprovers ? (
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    size="sm"
                    aria-label={`Remove ${approver.label} as approver`}
                    disabled={setApprovers.isPending}
                    onClick={() =>
                      setApprovers.mutate({ workspaceId, decisionId: decision.id, remove: [approver.id] })
                    }
                  >
                    <IconX size={13} />
                  </ActionIcon>
                ) : null}
              </Group>
              {approver.state === "DECLINED" && approver.comment ? (
                <div className="ml-6 mt-1">
                  <MarkdownRenderer content={approver.comment} variant="compact" />
                </div>
              ) : null}
            </div>
          );
        })}
      </Stack>

      {decision.canRespond && !declining ? (
        <Group gap="xs" mt="sm">
          <Text size="sm" className="text-text-secondary">
            {iHaveApproved ? "You approved this." : iHaveDeclined ? "You declined this." : "Your approval is needed."}
          </Text>
          {!iHaveApproved ? (
            <Button
              size="xs"
              loading={respond.isPending && respond.variables?.response === "APPROVE"}
              disabled={respond.isPending}
              onClick={() => respond.mutate({ workspaceId, decisionId: decision.id, response: "APPROVE" })}
            >
              Approve
            </Button>
          ) : null}
          <Button size="xs" variant="default" disabled={respond.isPending} onClick={() => setDeclining(true)}>
            {iHaveApproved ? "Decline instead" : iHaveDeclined ? "Change my reason" : "Decline"}
          </Button>
        </Group>
      ) : null}

      {decision.canRespond && declining ? (
        <Stack gap="xs" mt="sm">
          <Text size="sm" fw={500}>
            Why are you declining?
          </Text>
          <MarkdownInput
            value={declineComment}
            onChange={(value) => setDeclineComment(value)}
            placeholder="What would need to change for you to approve"
            minRows={2}
            maxRows={8}
            disabled={respond.isPending}
          />
          <Group gap="xs">
            <Button
              size="xs"
              color="red"
              loading={respond.isPending}
              disabled={declineComment.trim().length === 0}
              onClick={() =>
                respond.mutate({
                  workspaceId,
                  decisionId: decision.id,
                  response: "DECLINE",
                  comment: declineComment.trim(),
                })
              }
            >
              Decline
            </Button>
            <Button size="xs" variant="subtle" color="gray" disabled={respond.isPending} onClick={() => setDeclining(false)}>
              Cancel
            </Button>
          </Group>
        </Stack>
      ) : null}

      {!decision.approvalsLive && decision.status === "OPEN" ? (
        <Text size="xs" mt="sm" className="text-text-muted">
          Approvers are asked once this is marked proposed.
        </Text>
      ) : null}

      {canEditApprovers ? <Group mt="sm">{picker}</Group> : null}
    </Panel>
  );
}
