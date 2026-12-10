"use client";

import { useCallback, useMemo } from "react";
import { api } from "~/trpc/react";
import type {
  ActivityItem,
  UseActivityReturn,
} from "~/app/_components/shared/activityTypes";

/**
 * Decision flavor of the app-wide activity paradigm (mirrors
 * {@link usePageActivity}): adapts a Decision's comments to the shared
 * ActivitySection contract, so decisions get the same comment block as
 * tickets and pages.
 *
 * Comments only. What happened to the decision itself (logged, accepted,
 * approved, declined) stays in its History section, which shows each event
 * with its exact time; those rows are not repeated here.
 *
 * `decisionId` is the row id, never the `D-0042` label, so the list query
 * has one cache key per decision.
 */
export function useDecisionActivity(
  workspaceId: string,
  decisionId: string,
): UseActivityReturn {
  const utils = api.useUtils();
  const enabled = !!workspaceId && !!decisionId;

  const { data: comments, isLoading } = api.decisionComment.list.useQuery(
    { workspaceId, decisionId },
    { enabled },
  );

  const invalidate = useCallback(() => {
    void utils.decisionComment.list.invalidate({ workspaceId, decisionId });
  }, [utils, workspaceId, decisionId]);

  const addCommentMutation = api.decisionComment.create.useMutation({
    onSuccess: invalidate,
  });
  const deleteCommentMutation = api.decisionComment.delete.useMutation({
    onSuccess: invalidate,
  });
  const updateCommentMutation = api.decisionComment.update.useMutation({
    onSuccess: invalidate,
  });

  const items: ActivityItem[] = useMemo(
    () =>
      (comments ?? []).map(
        (c): ActivityItem => ({
          type: "comment" as const,
          id: c.id,
          content: c.body,
          createdAt: new Date(c.createdAt),
          updatedAt: c.updatedAt ? new Date(c.updatedAt) : undefined,
          author: c.createdBy,
        }),
      ),
    [comments],
  );

  const addComment = useCallback(
    async (content: string) => {
      await addCommentMutation.mutateAsync({ workspaceId, decisionId, body: content });
    },
    [addCommentMutation, workspaceId, decisionId],
  );

  const deleteComment = useCallback(
    (commentId: string) => {
      deleteCommentMutation.mutate({ commentId });
    },
    [deleteCommentMutation],
  );

  const editComment = useCallback(
    async (commentId: string, content: string) => {
      await updateCommentMutation.mutateAsync({ commentId, body: content });
    },
    [updateCommentMutation],
  );

  return {
    items,
    count: items.length,
    isLoading,
    addComment,
    deleteComment,
    editComment,
    invalidate,
  };
}
