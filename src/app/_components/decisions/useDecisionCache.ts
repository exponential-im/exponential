"use client";

import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { api, type RouterOutputs } from "~/trpc/react";

type DecisionDetailData = RouterOutputs["decision"]["get"];

/** The fields an in-place edit may write ahead of the server (ticket 1049). */
export type DecisionOptimisticPatch = Partial<
  Pick<DecisionDetailData, "title" | "statement" | "body" | "status">
>;

/**
 * Apply an in-place edit to a cached `decision.get` result, or leave it alone
 * when it holds another decision. The title is stored trimmed with an empty
 * one meaning none, as `decision.update` stores it.
 */
export function applyDecisionPatch<T extends { id: string } & DecisionOptimisticPatch>(
  cached: T | undefined,
  decisionId: string,
  patch: DecisionOptimisticPatch,
): T | undefined {
  if (!cached || cached.id !== decisionId) return cached;
  const next = { ...cached, ...patch };
  if (patch.title !== undefined) next.title = patch.title?.trim() ? patch.title.trim() : null;
  return next;
}

export type DecisionCacheSnapshot = Array<[QueryKey, DecisionDetailData | undefined]>;

/**
 * Optimistic writes to every cached `decision.get` that holds one decision.
 * A page may cache it under its id or its `D-0344` label, so this patches
 * all of them by row id rather than by one query key.
 */
export function useDecisionCache() {
  const queryClient = useQueryClient();
  const allDetails = { queryKey: getQueryKey(api.decision.get) };

  /** Stop in-flight reads that would overwrite the patch, then remember what was there. */
  const snapshot = async (): Promise<DecisionCacheSnapshot> => {
    await queryClient.cancelQueries(allDetails);
    return queryClient.getQueriesData<DecisionDetailData>(allDetails);
  };

  const restore = (snap: DecisionCacheSnapshot | undefined) => {
    for (const [key, data] of snap ?? []) queryClient.setQueryData(key, data);
  };

  const patch = (decisionId: string, fields: DecisionOptimisticPatch) => {
    queryClient.setQueriesData<DecisionDetailData>(allDetails, (old) =>
      applyDecisionPatch(old, decisionId, fields),
    );
  };

  return { snapshot, restore, patch };
}
