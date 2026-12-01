"use client";

import { useState } from "react";
import { ActionIcon, Button, Group, Select, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPlus, IconUser, IconX } from "@tabler/icons-react";
import { Panel, Pill, type PillTone } from "~/app/_components/ui";
import { api, type RouterOutputs } from "~/trpc/react";

/**
 * Required approvers on a Decision (ADR-0090): who must approve before it
 * can be accepted, where each of them stands, and the viewer's own Approve
 * button when they are one of them. People with edit access name and remove
 * approvers here while the decision is still undecided. Rendered inside
 * `DecisionDetail`, so the full page, the Decision Log peek and the Inbox
 * peek all carry it.
 */

type DecisionDetailData = RouterOutputs["decision"]["get"];
type Approver = DecisionDetailData["approvers"][number];

function statePill(approver: Approver): { tone: PillTone; label: string } {
  if (approver.state === "APPROVED") return { tone: "brand", label: "Approved" };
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
    "id" | "status" | "approvers" | "waitingOn" | "blocked" | "canRespond" | "approvalsLive" | "canEditApprovers"
  >;
}) {
  const utils = api.useUtils();
  const [adding, setAdding] = useState(false);
  const { approvers, canEditApprovers } = decision;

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
    onSuccess: refresh,
    onError: onError("Couldn't record your answer"),
  });

  // Candidates load only once someone opens the picker.
  const { data: members } = api.workspace.listMembers.useQuery({ workspaceId }, { enabled: adding });
  const namedUserIds = new Set(approvers.map((approver) => approver.userId));
  const personOptions = (members ?? [])
    // An agent account cannot approve, so it is never offered.
    .filter((member) => !member.isAgent && !namedUserIds.has(member.id))
    .map((member) => ({ value: `user:${member.id}`, label: member.name ?? member.email ?? "Unknown" }));

  if (approvers.length === 0 && !canEditApprovers) return null;

  const picker = adding ? (
    <Select
      aria-label="Add a required approver"
      placeholder="Pick a person"
      data={personOptions}
      searchable
      autoFocus
      size="xs"
      nothingFoundMessage="No match"
      disabled={setApprovers.isPending}
      onChange={(value) => {
        if (!value) return;
        const [, id] = value.split(":");
        if (!id) return;
        setApprovers.mutate({ workspaceId, decisionId: decision.id, add: [{ userId: id }] });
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
          const pill = statePill(approver);
          return (
            <Group key={approver.id} gap="xs" wrap="nowrap" align="center" data-testid="decision-approver">
              <IconUser size={14} className="shrink-0 text-text-muted" />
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
              {canEditApprovers ? (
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
          );
        })}
      </Stack>

      {decision.canRespond && !iHaveApproved ? (
        <Group gap="xs" mt="sm">
          <Text size="sm" className="text-text-secondary">
            Your approval is needed.
          </Text>
          <Button
            size="xs"
            loading={respond.isPending}
            onClick={() => respond.mutate({ workspaceId, decisionId: decision.id, response: "APPROVE" })}
          >
            Approve
          </Button>
        </Group>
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
