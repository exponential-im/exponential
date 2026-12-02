"use client";

import { useEffect, useRef } from "react";
import { Group, Loader, Stack, Text, Title } from "@mantine/core";
import { IconHistory } from "@tabler/icons-react";
import { api } from "~/trpc/react";
import {
  decisionEventTone,
  describeDecisionEvent,
  formatEventTime,
} from "~/lib/decision-history";

const TONE_DOT: Record<ReturnType<typeof decisionEventTone>, string> = {
  positive: "bg-brand-success",
  negative: "bg-brand-error",
  neutral: "bg-text-muted",
};

/**
 * The History section of a decision: one line per recorded event (logged,
 * edited, confirmed, accepted, approvers named, approved, declined), oldest
 * first, each with who did it and the exact date and time.
 *
 * Decisions logged before events were recorded have no "logged" row, so the
 * decision's own `createdAt` and author stand in for it.
 */
export function DecisionHistory({
  workspaceId,
  decisionId,
  fetchedAt,
  createdAt,
  createdByName,
}: {
  workspaceId: string;
  decisionId: string;
  /**
   * When the detail query last fetched the decision. Every change to a
   * decision (edit, status, confirm, an approval answer) re-fetches it, so a
   * new value reloads the history; approvals do not touch `updatedAt`.
   */
  fetchedAt: number;
  createdAt: Date | string;
  createdByName: string | null;
}) {
  const utils = api.useUtils();
  const { data: events, isLoading, error } = api.decision.listEvents.useQuery(
    { workspaceId, decisionId },
    { enabled: !!workspaceId && !!decisionId },
  );

  const version = fetchedAt;
  const seenVersion = useRef(version);
  useEffect(() => {
    if (seenVersion.current === version) return;
    seenVersion.current = version;
    void utils.decision.listEvents.invalidate({ workspaceId, decisionId });
  }, [utils, workspaceId, decisionId, version]);

  const rows = events ?? [];
  const hasOrigin = rows.some((e) => e.action === "created" || e.action === "confirmed");

  return (
    <>
      <Title order={5} className="text-text-secondary" mb="xs">
        <Group gap={6}>
          <IconHistory size={14} />
          History
        </Group>
      </Title>
      {isLoading ? (
        <Loader size="xs" />
      ) : error ? (
        // Never show a partial history as if it were the whole story.
        <Text size="sm" className="text-text-muted">
          History is unavailable right now. Reload the page to try again.
        </Text>
      ) : (
        <Stack gap={6} data-testid="decision-history">
          {!hasOrigin ? (
            <HistoryRow
              tone="neutral"
              actorName={createdByName ?? "Someone"}
              text="logged this decision"
              at={createdAt}
            />
          ) : null}
          {rows.map((event) => {
            const actorName = event.actor?.name ?? (event.actor ? "Unnamed user" : "A deleted user");
            return (
              <HistoryRow
                key={event.id}
                tone={decisionEventTone(event.action)}
                actorName={actorName}
                isAgent={event.actor?.isAgent ?? false}
                text={describeDecisionEvent(event, event.actor?.name)}
                at={event.createdAt}
              />
            );
          })}
        </Stack>
      )}
    </>
  );
}

function HistoryRow({
  tone,
  actorName,
  isAgent = false,
  text,
  at,
}: {
  tone: ReturnType<typeof decisionEventTone>;
  actorName: string;
  isAgent?: boolean;
  text: string;
  at: Date | string;
}) {
  return (
    <div className="flex items-start gap-2 text-sm leading-5">
      <span className={`mt-2 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${TONE_DOT[tone]}`} />
      <span className="min-w-0 flex-1">
        <span className="font-medium text-text-primary">{actorName}</span>
        {isAgent ? <span className="text-text-muted"> (agent)</span> : null}{" "}
        <span className="text-text-secondary">{text}</span>
      </span>
      <Text
        component="time"
        dateTime={new Date(at).toISOString()}
        size="xs"
        className="shrink-0 text-text-muted tabular-nums"
      >
        {formatEventTime(at)}
      </Text>
    </div>
  );
}
