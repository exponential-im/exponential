"use client";

import { useMemo } from "react";
import { useSession } from "next-auth/react";
import { ActivityFeed } from "~/app/_components/shared/ActivityFeed";
import { ActivityComposer } from "~/app/_components/shared/ActivityComposer";
import { InlineCommentComposer } from "~/app/_components/shared/InlineCommentComposer";
import { useWorkspaceMentionCandidates } from "~/hooks/useWorkspaceMentionCandidates";
import type {
  UseActivityReturn,
  ActivityFilter,
} from "~/app/_components/shared/activityTypes";

/** How the composer under the feed is drawn. */
export type ActivityComposerStyle = "full" | "inline";

/**
 * THE entity activity block: unified timeline (comments + audit events) plus
 * the composer. One component for every entity surface - pages call their
 * entity's `useXActivity` hook and hand the result here, so ticket, feature,
 * scope, knowledge-page and decision timelines are literally the same code
 * path. Most surfaces want the header and filter too: use `ActivitySection`.
 *
 * @mention candidates default to the canonical workspace list (members +
 * linked-team members + agents); a hook may override with a richer set.
 */
export function ActivityTimeline({
  activity,
  filter,
  composer = "full",
}: {
  activity: UseActivityReturn;
  filter?: ActivityFilter;
  /**
   * "full": the always-open Markdown composer. "inline": the quiet one-line
   * row that opens into the same editor on click, for document-like surfaces.
   */
  composer?: ActivityComposerStyle;
}) {
  const { data: session } = useSession();
  const workspaceCandidates = useWorkspaceMentionCandidates();
  const mentionCandidates = activity.mentionCandidates ?? workspaceCandidates;
  const mentionNames = useMemo(
    () => activity.mentionNames ?? mentionCandidates.map((c) => c.name),
    [activity.mentionNames, mentionCandidates],
  );

  return (
    <div>
      <ActivityFeed
        items={activity.items}
        filter={filter}
        currentUserId={session?.user?.id}
        onDeleteComment={activity.deleteComment}
        onEditComment={activity.editComment}
        mentionNames={mentionNames}
        mentionCandidates={mentionCandidates}
        emptyMessage="No comments yet. Start the discussion!"
      />
      {composer === "inline" ? (
        <InlineCommentComposer
          onSubmit={activity.addComment}
          mentionCandidates={mentionCandidates}
          author={session?.user}
        />
      ) : (
        <ActivityComposer
          onAddComment={activity.addComment}
          commentPlaceholder="Leave a comment... Use @ to mention"
          mentionCandidates={mentionCandidates}
        />
      )}
    </div>
  );
}
