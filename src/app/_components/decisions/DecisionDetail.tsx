"use client";

import { decisionPath } from "~/lib/decision-label";
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Divider,
  Group,
  Paper,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { IconMicrophone, IconPencil, IconQuote } from "@tabler/icons-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { notifications } from "@mantine/notifications";
import { DecisionActionsPanel } from "~/app/_components/decisions/DecisionActionsPanel";
import {
  DecisionApprovalsPanel,
  formatNameList,
} from "~/app/_components/decisions/DecisionApprovalsPanel";
import { DecisionCommentsSection } from "~/app/_components/decisions/DecisionCommentsSection";
import { DecisionHistory } from "~/app/_components/decisions/DecisionHistory";
import { DecisionLinksPanel } from "~/app/_components/decisions/DecisionLinksPanel";
import { DecisionScopePanel } from "~/app/_components/decisions/DecisionScopePanel";
import { DecisionStatusMenu } from "~/app/_components/decisions/DecisionStatusMenu";
import { DecisionTags } from "~/app/_components/decisions/DecisionTags";
import { DraftAdrButton } from "~/app/_components/decisions/DraftAdrModal";
import { MarkdownRenderer } from "~/app/_components/shared/MarkdownRenderer";
import { relativeTime } from "~/app/_components/home/activity/activityRow";
import { DetailPreview, decisionStatusBadge, type PeekPreview } from "./DetailPreview";
import {
  evidenceHref,
  formatEvidenceTime,
  parseEvidence,
} from "~/lib/decision-evidence";
import { api } from "~/trpc/react";
import { useWorkspace } from "~/providers/WorkspaceProvider";
import { useDocumentTitle } from "~/hooks/useDocumentTitle";
import { agentDecisionAuthor } from "~/lib/decision-log";
import { decisionRowText } from "~/lib/decision-groups";
import {
  DecisionBodyField,
  DecisionHeadingFields,
} from "~/app/_components/decisions/DecisionInlineFields";

/**
 * A Decision's content (ADR-0060): statement, status, provenance (the
 * meeting and ceremony it came from, with each evidence quote deep-linked
 * to its transcript turn), deciders, the supersession chain and links. An
 * accepted decision also offers "Draft ADR" — the file it would become. An
 * agent-logged draft carries a confirm / reject banner for its reviewer.
 * Shared by the full page at `/decisions/d/[decisionId]` and the Decision
 * Log's peek drawer, so the two can never drift apart.
 *
 * People who can edit the decision change its title, statement, body,
 * status and Pillars in place (ticket 1049); everyone else sees the same
 * page read-only. Everyone who can see it can comment on it (ticket 1051).
 */

function formatDate(value: Date | string | null): string | null {
  if (!value) return null;
  return new Date(value).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function DecisionDetail({
  workspaceId,
  workspaceSlug,
  decisionId,
  preview,
  onReviewed,
  namesTab = false,
  showWorkspace = false,
}: {
  workspaceId: string;
  workspaceSlug: string;
  decisionId: string;
  /** The Decision Log row's header, painted while the detail loads. */
  preview?: PeekPreview;
  /**
   * Called once a draft is confirmed or rejected. The inbox peek moves on to
   * the next draft; without it, a reject returns to the Decision Log.
   */
  onReviewed?: () => void;
  /** Name the browser tab after the decision — the full page only, not a peek. */
  namesTab?: boolean;
  /** Name the workspace in the kicker row: the inbox spans workspaces and has no breadcrumb. */
  showWorkspace?: boolean;
}) {
  const { workspace } = useWorkspace();
  const {
    data: decision,
    dataUpdatedAt: decisionFetchedAt,
    isLoading,
    error,
  } = api.decision.get.useQuery(
    // `decisionId` is the row id or the `D-0344` label, whichever the link
    // carried, so edits invalidate `decision.get` by workspace, never by one key.
    { workspaceId, decisionId },
    { enabled: !!workspaceId && !!decisionId },
  );
  useDocumentTitle(namesTab && decision ? decisionRowText(decision) : null);
  // Where this decision has been posted (ADR-0075). Read only once the decision itself
  // has loaded, since the read is gated on viewing it.
  const { data: outboundPosts } = api.decision.outboundPosts.useQuery(
    { workspaceId, decisionId },
    {
      enabled: !!workspaceId && !!decisionId && !!decision,
      // Delivery happens after the producing request returns, so a row is briefly
      // pending; poll until it settles, then stop.
      refetchInterval: (query) =>
        query.state.data?.some((post) => post.status === "pending") ? 3000 : false,
    },
  );
  const sentPosts = (outboundPosts ?? []).filter((post) => post.status === "sent");
  const router = useRouter();
  const utils = api.useUtils();
  const onReviewError = (error: { message: string }) =>
    notifications.show({ title: "Couldn't review the draft", message: error.message, color: "red" });
  const confirmDraft = api.decision.confirmDraft.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.decision.get.invalidate({ workspaceId }),
        utils.decision.outboundPosts.invalidate({ workspaceId }),
        utils.decision.list.invalidate(),
        utils.inbox.invalidate(),
      ]);
      onReviewed?.();
    },
    onError: onReviewError,
  });
  const rejectDraft = api.decision.rejectDraft.useMutation({
    onSuccess: async () => {
      await utils.inbox.invalidate();
      if (onReviewed) onReviewed();
      else router.push(`/w/${workspaceSlug}/decisions`);
    },
    onError: onReviewError,
  });

  if (isLoading) return <DetailPreview preview={preview} />;

  if (error ?? !decision) {
    return (
      <Text className="text-text-secondary">
        {error?.data?.code === "FORBIDDEN"
          ? "You don't have access to this decision."
          : "Decision not found."}
      </Text>
    );
  }

  const evidence = parseEvidence(decision.evidence);
  const meeting = decision.transcriptionSession;
  const decided = formatDate(decision.decidedAt);
  const decisionHref = (label: string) => decisionPath(workspaceSlug, label);
  const statusBadge = decisionStatusBadge(decision.status);
  // Required approvers who have not approved (ADR-0090): accepting is refused
  // until they have, so the controls that accept say so instead of failing.
  const unapproved = [...decision.waitingOn, ...decision.blocked];
  const acceptBlockedReason = unapproved.length > 0 ? `Waiting on ${formatNameList(unapproved)}` : null;

  return (
    <>
      <Group justify="space-between" align="flex-start" mt="md" mb="xs" wrap="nowrap">
        <div className="min-w-0 flex-1">
          <Group gap="sm" mb={4}>
            <Text size="sm" fw={700} className="text-text-secondary">
              {decision.label}
            </Text>
            {decision.canEdit ? (
              <DecisionStatusMenu
                workspaceId={workspaceId}
                decision={{ id: decision.id, label: decision.label, status: decision.status }}
                acceptBlockedReason={acceptBlockedReason}
                badge={statusBadge}
              />
            ) : (
              <Badge variant="light" color={statusBadge.color}>
                {statusBadge.label}
              </Badge>
            )}
            <Badge
              variant="outline"
              color="gray"
              leftSection={
                decision.source === "MEETING" ? (
                  <IconMicrophone size={11} />
                ) : (
                  <IconPencil size={11} />
                )
              }
            >
              {decision.source === "MEETING"
                ? "meeting"
                : decision.source === "AGENT"
                  ? `logged by ${agentDecisionAuthor(decision) ?? "an agent"}`
                  : "manual"}
            </Badge>
            {/* Same muted label as the inbox's action peek. */}
            {showWorkspace && workspace?.name && (
              <Text size="xs" className="min-w-0 truncate text-text-muted">
                {workspace.name}
              </Text>
            )}
          </Group>
          {decision.canEdit ? (
            <DecisionHeadingFields
              workspaceId={workspaceId}
              decisionId={decision.id}
              title={decision.title}
              statement={decision.statement}
              approvers={decision.approvers}
            />
          ) : (
            <>
              <Title order={2} className="min-w-0">
                {decisionRowText(decision)}
              </Title>
              {decision.title?.trim() ? (
                <Text size="md" mt={4} className="text-text-secondary">
                  {decision.statement}
                </Text>
              ) : null}
            </>
          )}
          <Group gap="xs" mt={6}>
            {decision.product ? (
              <Badge variant="outline" color="gray">
                {decision.product.name}
              </Badge>
            ) : (
              <Badge variant="outline" color="gray">
                workspace-wide
              </Badge>
            )}
            {decision.project ? (
              <Badge
                variant="outline"
                color="gray"
                component={Link}
                href={`/w/${workspaceSlug}/projects/${decision.project.slug}`}
                className="cursor-pointer"
              >
                {decision.project.name}
              </Badge>
            ) : null}
            {decision.occurrence ? (
              <Badge variant="outline" color="gray">
                {decision.occurrence.ceremony.name}
                {decision.occurrence.scheduledStart
                  ? ` · ${formatDate(decision.occurrence.scheduledStart)}`
                  : ""}
              </Badge>
            ) : null}
            {decided ? (
              <Text size="sm" className="text-text-secondary">
                Decided {decided}
              </Text>
            ) : null}
          </Group>
          <DecisionTags
            workspaceId={workspaceId}
            workspaceSlug={workspaceSlug}
            decisionId={decision.id}
            canEdit={decision.canEdit}
          />
        </div>
        <Group gap="xs" wrap="nowrap" className="shrink-0">
          {decision.status === "ACCEPTED" ? (
            <DraftAdrButton workspaceId={workspaceId} decisionId={decision.id} />
          ) : null}
        </Group>
      </Group>

      {decision.reviewState === "DRAFT" ? (
        <Alert color="yellow" variant="light" mt="md" title="Draft — not in the Decision Log yet">
          <Text size="sm">
            An agent proposed this. It stays out of the Decision Log, and out of
            every count, until a person confirms it.
          </Text>
          {decision.canEdit ? (
            <Group gap="xs" mt="sm">
              <Button
                size="xs"
                loading={confirmDraft.isPending && confirmDraft.variables?.status === undefined}
                disabled={confirmDraft.isPending || rejectDraft.isPending}
                onClick={() => confirmDraft.mutate({ workspaceId, decisionId: decision.id })}
              >
                Confirm
              </Button>
              {decision.status !== "ACCEPTED" ? (
                <Button
                  size="xs"
                  variant="light"
                  loading={confirmDraft.isPending && confirmDraft.variables?.status === "ACCEPTED"}
                  disabled={confirmDraft.isPending || rejectDraft.isPending || !!acceptBlockedReason}
                  title={acceptBlockedReason ?? undefined}
                  onClick={() =>
                    confirmDraft.mutate({ workspaceId, decisionId: decision.id, status: "ACCEPTED" })
                  }
                >
                  Confirm as accepted
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="subtle"
                color="gray"
                loading={rejectDraft.isPending}
                disabled={confirmDraft.isPending}
                onClick={() => rejectDraft.mutate({ workspaceId, decisionId: decision.id })}
              >
                Reject
              </Button>
            </Group>
          ) : null}
        </Alert>
      ) : null}

      <DecisionApprovalsPanel workspaceId={workspaceId} decision={decision} />

      <Stack gap={4} mt="md">
        {meeting ? (
          <Text size="sm" className="text-text-secondary">
            Decided in{" "}
            <Anchor component={Link} href={`/recording/${meeting.id}`} size="sm">
              {meeting.title ?? "Meeting"}
            </Anchor>
            {meeting.meetingDate ? ` — ${formatDate(meeting.meetingDate)}` : ""}
          </Text>
        ) : null}
        {decision.deciders.length > 0 ? (
          <Text size="sm" className="text-text-secondary">
            Deciders: {decision.deciders.map((d) => d.name).join(", ")}
          </Text>
        ) : null}
        {decision.owner ? (
          <Text size="sm" className="text-text-secondary">
            Owner: {decision.owner.name ?? decision.owner.email}
          </Text>
        ) : null}
        {sentPosts.map((post) => (
          <Text key={post.id} size="xs" className="text-text-muted">
            Posted to {post.roomName}
            {post.sentAt ? ` · ${relativeTime(new Date(post.sentAt))}` : ""}
          </Text>
        ))}
        {decision.supersededBy ? (
          <Text size="sm" className="text-text-secondary">
            Superseded by{" "}
            <Anchor component={Link} href={decisionHref(decision.supersededBy.label)} size="sm">
              {decision.supersededBy.label}
            </Anchor>{" "}
            — {decisionRowText(decision.supersededBy)}
          </Text>
        ) : null}
        {decision.supersedes.map((d) => (
          <Text key={d.id} size="sm" className="text-text-secondary">
            Supersedes{" "}
            <Anchor component={Link} href={decisionHref(d.label)} size="sm">
              {d.label}
            </Anchor>{" "}
            — {decisionRowText(d)}
          </Text>
        ))}
      </Stack>

      {evidence.length > 0 && meeting ? (
        <>
          <Divider my="lg" />
          <Title order={5} className="text-text-secondary" mb="xs">
            <Group gap={6}>
              <IconQuote size={14} />
              Evidence
            </Group>
          </Title>
          <Stack gap="xs">
            {evidence
              .slice()
              .sort((a, b) => a.turnIndex - b.turnIndex)
              .map((turn) => {
                const time = formatEvidenceTime(turn.startTime);
                return (
                  <Paper
                    key={turn.turnIndex}
                    p="sm"
                    withBorder
                    className="bg-surface-secondary"
                    component={Link}
                    href={evidenceHref(meeting.id, turn.turnIndex)}
                  >
                    <Text size="xs" fw={600} className="text-text-secondary">
                      {turn.speaker ?? "Unknown"}
                      {time ? ` · ${time}` : ""}
                      <Text span size="xs" fw={400} className="text-text-muted">
                        {" "}
                        · turn {turn.turnIndex + 1} in the transcript
                      </Text>
                    </Text>
                    <Text size="sm" mt={4}>
                      “{turn.text}”
                    </Text>
                  </Paper>
                );
              })}
          </Stack>
        </>
      ) : null}

      <Divider my="lg" />
      <DecisionScopePanel
        workspaceId={workspaceId}
        workspaceSlug={workspaceSlug}
        decision={decision}
        canEdit={decision.canEdit}
      />

      <Divider my="lg" />
      <DecisionLinksPanel
        workspaceId={workspaceId}
        decisionId={decision.id}
        links={decision.links}
        canEdit={decision.canEdit}
      />

      <Divider my="lg" />
      <DecisionActionsPanel
        workspaceId={workspaceId}
        decisionId={decision.id}
        links={decision.links}
        canEdit={decision.canEdit}
      />

      {decision.canEdit ? (
        <>
          <Divider my="lg" />
          <DecisionBodyField
            workspaceId={workspaceId}
            decisionId={decision.id}
            body={decision.body}
          />
        </>
      ) : decision.body ? (
        <>
          <Divider my="lg" />
          <MarkdownRenderer content={decision.body} variant="prose" />
        </>
      ) : null}

      <Divider my="lg" />
      <DecisionCommentsSection workspaceId={workspaceId} decisionId={decision.id} />

      <Divider my="lg" />
      <DecisionHistory
        workspaceId={workspaceId}
        decisionId={decision.id}
        fetchedAt={decisionFetchedAt}
        createdAt={decision.createdAt}
        createdByName={decision.createdBy.name}
      />
    </>
  );
}
