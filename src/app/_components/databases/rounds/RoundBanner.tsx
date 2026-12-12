"use client";

import { useState } from "react";
import { Button, Group, Text, UnstyledButton } from "@mantine/core";
import { IconLock, IconLockOpen } from "@tabler/icons-react";
import { Panel, Pill } from "~/app/_components/ui";
import type { RouterOutputs } from "~/trpc/react";

export type RoundView = RouterOutputs["database"]["getRounds"]["rounds"][number];

interface RoundBannerProps {
  round: RoundView;
  viewerId: string;
  personName: (userId: string) => string;
  onSubmit: () => void;
  onReveal: () => void;
  onClose: () => void;
  busy?: boolean;
}

const EVENT_TEXT: Record<string, string> = {
  started: "started the round",
  answered: "answered",
  cleared: "cleared an answer",
  changed: "changed an answer after the reveal",
  submitted: "submitted",
  revealed: "revealed",
  revote: "started a new vote on a row",
  closed: "closed the round",
  members: "changed the people",
};

const REASON_TEXT: Record<string, string> = {
  ALL_ANSWERED: "everyone answered",
  ALL_SUBMITTED: "everyone submitted",
  EARLY: "revealed early",
  DEADLINE: "the deadline passed",
  CLOSED: "the round was closed",
  MEMBER_REMOVED: "the last person waited for was removed",
};

function formatWhen(date: Date | string): string {
  return new Date(date).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/**
 * The banner above a database table while a round is open (ADR-0092): who is
 * in it and how far each has got, Submit for a round revealed all at once,
 * and Reveal now / Close for the starter or the page's owner. A reader who is
 * not in the round is told what they can't see yet.
 */
export function RoundBanner({ round, viewerId, personName, onSubmit, onReveal, onClose, busy }: RoundBannerProps) {
  const [showLog, setShowLog] = useState(false);
  const rows = Object.values(round.rows);
  const revealedRows = rows.filter((r) => r.revealed).length;
  const allRevealed = round.revealScope === "ROUND" ? round.revealedAt !== null : rows.length > 0 && revealedRows === rows.length;
  const me = round.members.find((m) => m.userId === viewerId);

  // How far each person has got: cells answered of cells due (ROW scope), or Submitted (ROUND scope).
  const progress = (userId: string) => {
    let due = 0;
    let done = 0;
    for (const row of rows) {
      if (row.revealed) continue;
      for (const cell of Object.values(row.cells)) {
        if (cell.answeredBy?.includes(userId) ?? false) done += 1;
        if ((cell.answeredBy?.includes(userId) ?? false) || (cell.waitingFor?.includes(userId) ?? false)) due += 1;
      }
    }
    return { due, done };
  };

  const scopeText =
    round.revealScope === "ROW"
      ? "Each row shows once everyone due on it has answered."
      : "Everything shows once everyone has pressed Submit.";

  return (
    <Panel variant="muted" radius="md" padding="sm" className="mb-2">
      <Group justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
        <div className="min-w-0">
          <Group gap={6} wrap="nowrap">
            {allRevealed ? <IconLockOpen size={16} stroke={1.5} aria-hidden /> : <IconLock size={16} stroke={1.5} aria-hidden />}
            <Text size="sm" fw={600} truncate>
              {round.name}
            </Text>
            {round.anonymous ? <Pill size="xs">Anonymous</Pill> : null}
            {round.closesAt ? <Pill size="xs" tone="warning">Closes {formatWhen(round.closesAt)}</Pill> : null}
            {allRevealed && round.revealReason ? (
              <Pill size="xs" tone="brand">Revealed: {REASON_TEXT[round.revealReason] ?? round.revealReason}</Pill>
            ) : null}
          </Group>
          <Text size="xs" c="dimmed" mt={2}>
            {scopeText}
            {round.isMember
              ? " Only you can see your answers until then."
              : " You are not in this round: you will see the answers when they are revealed."}
            {round.revealScope === "ROW" && rows.length > 0 ? ` ${revealedRows} of ${rows.length} rows revealed.` : ""}
          </Text>
          <Group gap={6} mt={6}>
            {round.members.map((m) => {
              let status: string | null = null;
              if (round.revealScope === "ROUND") {
                status = m.submitted === undefined ? null : m.submitted ? "submitted" : "answering";
              } else if (!round.anonymous) {
                const p = progress(m.userId);
                status = p.due === 0 ? "done" : `${p.done} of ${p.due}`;
              }
              return (
                <Pill key={m.userId} size="xs" tone={m.userId === viewerId ? "brand" : "neutral"}>
                  {personName(m.userId)}
                  {status ? ` · ${status}` : ""}
                </Pill>
              );
            })}
            {round.anonymous && round.revealScope === "ROUND" ? (
              <Pill size="xs">{round.submittedCount} of {round.members.length} submitted</Pill>
            ) : null}
          </Group>
        </div>
        <Group gap={6} wrap="nowrap">
          {round.revealScope === "ROUND" && me && !round.revealedAt ? (
            <Button size="xs" color="brand" disabled={me.submitted === true} loading={busy} onClick={onSubmit}>
              {me.submitted ? "Submitted" : "Submit"}
            </Button>
          ) : null}
          {round.canManage && !allRevealed ? (
            <Button size="xs" variant="default" loading={busy} onClick={onReveal}>
              Reveal now
            </Button>
          ) : null}
          {round.canManage ? (
            <Button size="xs" variant="subtle" color="gray" loading={busy} onClick={onClose}>
              Close round
            </Button>
          ) : null}
        </Group>
      </Group>
      {round.events.length > 0 ? (
        <div className="mt-2">
          <UnstyledButton onClick={() => setShowLog((v) => !v)}>
            <Text size="xs" c="dimmed">
              {showLog ? "Hide round log" : `Round log (${round.events.length})`}
            </Text>
          </UnstyledButton>
          {showLog ? (
            <ul className="mt-1 space-y-0.5">
              {round.events.slice(0, 30).map((e, i) => {
                const reason = (e.detail as { reason?: string } | null)?.reason;
                return (
                  <li key={i}>
                    <Text size="xs" c="dimmed">
                      {formatWhen(e.createdAt)} · {e.actorId ? personName(e.actorId) : e.kind === "revealed" ? "The round" : "Someone"}{" "}
                      {EVENT_TEXT[e.kind] ?? e.kind}
                      {reason ? ` (${REASON_TEXT[reason] ?? reason})` : ""}
                    </Text>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}
