"use client";

import { CollapsibleSection } from "~/app/_components/product/CollapsibleSection";
import {
  ActivityFilterMenu,
  useActivityFilter,
} from "~/app/_components/shared/ActivityFilterMenu";
import {
  ActivityTimeline,
  type ActivityComposerStyle,
} from "~/app/_components/shared/ActivityTimeline";
import type { UseActivityReturn } from "~/app/_components/shared/activityTypes";

/**
 * The ACTIVITY section of a detail surface, whole: the collapsible header,
 * the All / Comments / Changes filter and the {@link ActivityTimeline} (feed
 * plus composer). Every entity that takes comments renders this one
 * component - a ticket, a feature, a scope, an insight, a page, a decision -
 * so the header, the filter, the comment cards, in-place editing and the
 * composer cannot drift apart. A surface only supplies its entity's
 * `useXActivity` hook result.
 *
 * To make a new entity commentable: write its `useXActivity` hook returning
 * {@link UseActivityReturn}, then render `<ActivitySection activity={...} />`.
 * See dev-docs/COMMENTS.md.
 */
export function ActivitySection({
  activity,
  composer = "full",
  title = "Activity",
  withFilter = true,
  resetKey,
}: {
  activity: UseActivityReturn;
  /**
   * "full" is the always-open Markdown composer (work items). "inline" is
   * the one-line row that opens on click, for surfaces that are read like a
   * document (a page, a decision).
   */
  composer?: ActivityComposerStyle;
  title?: string;
  /**
   * False on a surface whose feed holds comments only (its changes are shown
   * elsewhere), where "Changes" would always be empty. Everything is shown.
   */
  withFilter?: boolean;
  /**
   * The entity's id on a surface that swaps entities without unmounting
   * (ticket nav arrows): the composer's draft lives inside the timeline, and
   * without a new key a half-typed comment would follow you to the next one.
   */
  resetKey?: string;
}) {
  const [filter, setFilter] = useActivityFilter();

  return (
    <CollapsibleSection
      title={title}
      action={
        withFilter ? <ActivityFilterMenu value={filter} onChange={setFilter} /> : undefined
      }
    >
      <ActivityTimeline
        key={resetKey}
        activity={activity}
        filter={withFilter ? filter : "all"}
        composer={composer}
      />
    </CollapsibleSection>
  );
}
