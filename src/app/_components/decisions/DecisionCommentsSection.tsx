"use client";

import { ActivitySection } from "~/app/_components/shared/ActivitySection";
import { useDecisionActivity } from "~/hooks/useDecisionActivity";

/**
 * Discussion under a Decision: the app-wide {@link ActivitySection} over the
 * decisionComment router, the same block tickets and pages use. Whoever can
 * view the decision can comment (server-enforced), so the composer shows for
 * every reader, read-only viewers included.
 *
 * A decision reads like a document, so the composer is the quiet one-line
 * row. There is no All / Comments / Changes filter: the changes are the
 * History section just below, and a "Changes" view here would always be empty.
 */
export function DecisionCommentsSection({
  workspaceId,
  decisionId,
}: {
  workspaceId: string;
  /** The row id, not the `D-0042` label. */
  decisionId: string;
}) {
  const activity = useDecisionActivity(workspaceId, decisionId);

  return (
    <div data-testid="decision-comments" data-print="hide">
      <ActivitySection
        activity={activity}
        title="Comments"
        composer="inline"
        withFilter={false}
        resetKey={decisionId}
      />
    </div>
  );
}
