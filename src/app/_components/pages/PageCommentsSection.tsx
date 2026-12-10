"use client";

import { ActivitySection } from "~/app/_components/shared/ActivitySection";
import { usePageActivity } from "~/hooks/usePageActivity";

/**
 * Discussion under a Knowledge Page body: the app-wide {@link ActivitySection}
 * over the pageComment router, the same code path tickets, features, scopes
 * and decisions use. View access is the commenting gate (server-enforced), so
 * the composer shows for everyone who can open the page.
 *
 * Unlike the ticket surfaces this sits under prose, so it stays quiet: no
 * rule above it, and the composer is the one-line row that opens into the
 * full Markdown editor on click.
 */
export function PageCommentsSection({ pageId }: { pageId: string }) {
  const activity = usePageActivity(pageId);

  return (
    // Activity is a working surface, not part of the page: printing a page
    // should give you the page.
    <div className="mt-16" data-print="hide">
      <ActivitySection activity={activity} composer="inline" />
    </div>
  );
}
