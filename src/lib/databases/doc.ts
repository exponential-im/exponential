import type { JSONContent } from "@tiptap/core";

import type { DatabaseMarkerRef } from "./marker";

/**
 * Every `database` node's (databaseId, viewId) pair in a doc, in document
 * order, each pair once — the doc-side twin of `collectDatabaseMarkers`.
 */
export function collectDatabaseNodeRefs(doc: JSONContent | null | undefined): DatabaseMarkerRef[] {
  const refs: DatabaseMarkerRef[] = [];
  const walk = (node: JSONContent) => {
    if (node.type === "database") {
      const databaseId = node.attrs?.databaseId;
      const rawView = node.attrs?.viewId;
      const viewId = typeof rawView === "string" && rawView ? rawView : null;
      if (
        typeof databaseId === "string" &&
        databaseId &&
        !refs.some((r) => r.databaseId === databaseId && r.viewId === viewId)
      ) {
        refs.push({ databaseId, viewId });
      }
    }
    node.content?.forEach(walk);
  };
  if (doc) walk(doc);
  return refs;
}

/**
 * Every `database` node's id in a ProseMirror doc, in document order, once
 * each — the doc-side twin of `collectDatabaseMarkerIds` for Markdown.
 */
export function collectDatabaseNodeIds(doc: JSONContent | null | undefined): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const walk = (node: JSONContent) => {
    if (node.type === "database") {
      const databaseId = node.attrs?.databaseId;
      if (typeof databaseId === "string" && databaseId && !seen.has(databaseId)) {
        seen.add(databaseId);
        ids.push(databaseId);
      }
    }
    node.content?.forEach(walk);
  };
  if (doc) walk(doc);
  return ids;
}
