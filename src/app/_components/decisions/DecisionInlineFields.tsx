"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Group, Modal, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPlus } from "@tabler/icons-react";
import { InlineEditableTitle } from "~/app/_components/shared/InlineEditableTitle";
import { MarkdownFieldEditor } from "~/app/_components/shared/MarkdownFieldEditor";
import { DECISION_TITLE_MAX_WORDS, countTitleWords } from "~/lib/decision-groups";
import { api } from "~/trpc/react";
import { useDecisionCache } from "./useDecisionCache";

/**
 * A Decision's title, statement and body, edited in place on its page the
 * way a Knowledge Page or a Pillar is (ticket 1049). Every save goes through
 * `decision.update`, which refuses agents and people without edit access,
 * so these fields render only for people who can edit the decision.
 */

/** Matches `decision.update`'s limits. */
export const DECISION_STATEMENT_MAX = 500;
export const DECISION_BODY_MAX = 20_000;
export const DECISION_TITLE_MAX_CHARS = 120;

/**
 * The approvers whose answer a new statement would clear (ADR-0090): anyone
 * who approved or declined the statement they read. Pending rows lose
 * nothing, so they need no warning.
 */
export function answeredApprovers(approvers: ReadonlyArray<{ label: string; state: string }>): string[] {
  return approvers.filter((row) => row.state !== "PENDING").map((row) => row.label);
}

/**
 * `decision.update` for title and statement, written to the cache first and
 * put back if the server refuses.
 */
function useOptimisticDecisionUpdate(workspaceId: string, errorTitle: string) {
  const utils = api.useUtils();
  const cache = useDecisionCache();
  return api.decision.update.useMutation({
    onMutate: async (input) => {
      const snap = await cache.snapshot();
      cache.patch(input.decisionId, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.statement !== undefined ? { statement: input.statement } : {}),
      });
      return { snap };
    },
    onError: (error, _input, context) => {
      cache.restore(context?.snap);
      notifications.show({ title: errorTitle, message: error.message, color: "red" });
    },
    onSettled: async () => {
      // A statement edit may have cleared approvals, and every edit adds a
      // history row; lists show the title as the row text.
      await Promise.all([
        utils.decision.get.invalidate({ workspaceId }),
        utils.decision.listEvents.invalidate(),
        utils.decision.list.invalidate(),
      ]);
    },
  });
}

/** Mantine's h2 size, which the read-only heading uses. */
const HEADING_SIZE = "1.625rem";

/**
 * The heading block for an editor: the title, then the statement. A decision
 * without a title reads by its statement, so the statement takes the heading
 * size and "Add a title" opens the title field above it.
 */
export function DecisionHeadingFields({
  workspaceId,
  decisionId,
  title,
  statement,
  approvers,
}: {
  workspaceId: string;
  decisionId: string;
  title: string | null;
  statement: string;
  approvers: ReadonlyArray<{ label: string; state: string }>;
}) {
  const hasTitle = !!title?.trim();
  const [addingTitle, setAddingTitle] = useState(false);
  const showTitle = hasTitle || addingTitle;
  return (
    <Stack gap={4}>
      {showTitle ? (
        <div
          // Leaving the new title field empty closes it again.
          onBlur={(e) => {
            const field = e.target;
            if (!hasTitle && field instanceof HTMLTextAreaElement && field.value.trim() === "") {
              setAddingTitle(false);
            }
          }}
        >
          <DecisionTitleField
            workspaceId={workspaceId}
            decisionId={decisionId}
            title={title}
            autoFocus={addingTitle && !hasTitle}
          />
        </div>
      ) : null}
      <DecisionStatementField
        workspaceId={workspaceId}
        decisionId={decisionId}
        statement={statement}
        approvers={approvers}
        asHeading={!showTitle}
      />
      {!showTitle ? (
        <div>
          <Button
            variant="subtle"
            color="gray"
            size="compact-xs"
            leftSection={<IconPlus size={12} />}
            onClick={() => setAddingTitle(true)}
          >
            Add a title
          </Button>
        </div>
      ) : null}
    </Stack>
  );
}

export function DecisionTitleField({
  workspaceId,
  decisionId,
  title,
  autoFocus = false,
}: {
  workspaceId: string;
  decisionId: string;
  title: string | null;
  autoFocus?: boolean;
}) {
  const update = useOptimisticDecisionUpdate(workspaceId, "Couldn't save the title");
  // Counted from the text being typed, so the advice shows before the save.
  const [draft, setDraft] = useState(title ?? "");
  const words = countTitleWords(draft);
  useEffect(() => setDraft(title ?? ""), [title]);
  const wrapper = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (autoFocus) wrapper.current?.querySelector("textarea")?.focus();
  }, [autoFocus]);
  return (
    <div ref={wrapper}>
      <InlineEditableTitle
        value={title ?? ""}
        editable
        allowEmpty
        maxLength={DECISION_TITLE_MAX_CHARS}
        ariaLabel="Decision title"
        placeholder={`Add a title: the outcome in ${DECISION_TITLE_MAX_WORDS} words or fewer`}
        fontSize={HEADING_SIZE}
        onDraftChange={setDraft}
        // An emptied title clears it, so the decision reads by its statement.
        onCommit={(next) => update.mutateAsync({ workspaceId, decisionId, title: next || null })}
      />
      {words > DECISION_TITLE_MAX_WORDS ? (
        <Text size="xs" className="text-text-muted">
          {words} words. Try {DECISION_TITLE_MAX_WORDS} or fewer so the list stays easy to scan.
        </Text>
      ) : null}
    </div>
  );
}

export function DecisionStatementField({
  workspaceId,
  decisionId,
  statement,
  approvers,
  asHeading = false,
}: {
  workspaceId: string;
  decisionId: string;
  statement: string;
  approvers: ReadonlyArray<{ label: string; state: string }>;
  /** Untitled: the statement is the decision's heading. */
  asHeading?: boolean;
}) {
  const update = useOptimisticDecisionUpdate(workspaceId, "Couldn't save the statement");
  // A pending confirmation: the new statement and how to finish the commit.
  const pending = useRef<{ resolve: () => void; reject: () => void } | null>(null);
  const [confirming, setConfirming] = useState<string[] | null>(null);

  const save = (next: string) => update.mutateAsync({ workspaceId, decisionId, statement: next });

  const commit = (next: string): Promise<unknown> => {
    const answered = answeredApprovers(approvers);
    if (answered.length === 0) return save(next);
    // Approvers answered the statement they read; changing it clears their
    // answers (ADR-0090), so ask first. Cancelling puts the old text back.
    return new Promise<void>((resolve, reject) => {
      pending.current = { resolve, reject };
      setConfirming(answered);
    }).then(() => save(next));
  };

  const close = (confirmed: boolean) => {
    if (confirmed) pending.current?.resolve();
    else pending.current?.reject();
    pending.current = null;
    setConfirming(null);
  };

  return (
    <>
      <InlineEditableTitle
        value={statement}
        editable
        maxLength={DECISION_STATEMENT_MAX}
        ariaLabel="Decision statement"
        placeholder="The question, or what was decided"
        fontSize={asHeading ? HEADING_SIZE : "1rem"}
        fontWeight={asHeading ? 700 : 400}
        colorClassName={asHeading ? "text-text-primary" : "text-text-secondary"}
        onCommit={commit}
      />
      <Modal opened={confirming !== null} onClose={() => close(false)} title="Change the statement?" centered>
        <Stack gap="md">
          <Text size="sm">
            {confirming?.join(", ")} already answered this statement. Changing it clears their
            answers, and they will be asked again.
          </Text>
          <Group justify="flex-end" gap="xs">
            <Button variant="subtle" color="gray" onClick={() => close(false)}>
              Keep the old statement
            </Button>
            <Button onClick={() => close(true)}>Change it</Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}

/**
 * The body, edited with the same surface as a Knowledge Page (autosaves as
 * you type). The editor shows the edit at once; a failed save keeps it
 * unsaved and the editor retries on the next change.
 */
export function DecisionBodyField({
  workspaceId,
  decisionId,
  body,
}: {
  workspaceId: string;
  decisionId: string;
  body: string | null;
}) {
  const utils = api.useUtils();
  const cache = useDecisionCache();
  const update = api.decision.update.useMutation();
  return (
    <MarkdownFieldEditor
      // The editor loads its content once per mount: one mount per decision.
      key={decisionId}
      markdown={body}
      placeholder="Add context, options and consequences… type / for blocks."
      onSave={async (next) => {
        if (next && next.length > DECISION_BODY_MAX) {
          throw new Error(
            `A decision's body fits ${DECISION_BODY_MAX.toLocaleString()} characters; this one has ${next.length.toLocaleString()}.`,
          );
        }
        await update.mutateAsync({ workspaceId, decisionId, body: next });
        // Patch rather than refetch: autosave runs as the person types.
        cache.patch(decisionId, { body: next });
        void utils.decision.listEvents.invalidate();
      }}
    />
  );
}
