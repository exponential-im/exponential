/**
 * How a Database block appears in a page's Markdown `body` (ADR-0078).
 *
 * The stored body holds a **marker only** — `<!-- database:<id> -->`, or
 * `<!-- database:<id> view:<viewId> -->` for a block showing a named view
 * (ADR-0089), on its own line — never rows: the client derives `body` from the ProseMirror doc
 * synchronously, with nothing but the node's attrs in hand. Readers expand the
 * marker into a table at read time (`expandDatabaseMarkers`), and the editor's
 * parse rule turns a marker — plus any table that follows it — back into the
 * node, so a round-tripped body keeps the block and writes nothing to rows.
 */

const MARKER_ID = "[A-Za-z0-9_-]+";

/**
 * The marker line for one database block. With no `viewId` the block shows
 * the database's first view — the only form before named views.
 */
export function databaseMarker(databaseId: string, viewId?: string | null): string {
  return viewId ? `<!-- database:${databaseId} view:${viewId} -->` : `<!-- database:${databaseId} -->`;
}

/** The marker comment's inside; group 1 is the database id, group 2 the view id when named. */
const MARKER_BODY = `<!--\\s*database:(${MARKER_ID})(?:\\s+view:(${MARKER_ID}))?\\s*-->`;

/** Matches a marker comment on its own (already trimmed); groups as {@link MARKER_BODY}. */
export const DATABASE_MARKER_RE = new RegExp(`^${MARKER_BODY}$`);

/** Matches a marker that stands on its own line; group 1 is the database id, group 2 the view id. */
export const DATABASE_MARKER_LINE_RE = new RegExp(`^[ \\t]*${MARKER_BODY}[ \\t]*$`, "gm");

/** One line: is it a marker? (The non-global twin of the line regex.) */
const MARKER_LINE_RE = new RegExp(`^[ \\t]*${MARKER_BODY}[ \\t]*$`);

/** The trailer `expandDatabaseMarkers` adds under a capped table. */
export const MORE_ROWS_LINE_RE = /^_\d+ more rows? not shown\._$/;

export function isDatabaseMarkerLine(line: string): boolean {
  return MARKER_LINE_RE.test(line);
}

/**
 * Drop the projected table (and "more rows" trailer) that sits directly
 * under each marker, keeping the marker. The Markdown twin of the editor's
 * parse rule: a body read expanded and written back through a Markdown
 * write is stored as markers again, so a later read expands once, never
 * twice, and a stale copy of the table never outlives the rows.
 */
export function stripProjectedTables(body: string): string {
  const lines = body.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    kept.push(line);
    if (!isDatabaseMarkerLine(line)) continue;
    let next = i + 1;
    while (next < lines.length && lines[next]!.trim() === "") next++;
    if (next >= lines.length || !lines[next]!.trimStart().startsWith("|")) continue;
    let end = next;
    while (end < lines.length && lines[end]!.trimStart().startsWith("|")) end++;
    let trailer = end;
    while (trailer < lines.length && lines[trailer]!.trim() === "") trailer++;
    if (trailer < lines.length && MORE_ROWS_LINE_RE.test(lines[trailer]!.trim())) end = trailer + 1;
    i = end - 1;
  }
  return kept.join("\n");
}

/** One block a marker stands for: a database, and the view it shows (null: the first view). */
export interface DatabaseMarkerRef {
  databaseId: string;
  viewId: string | null;
}

/**
 * Every block a body's markers name, in document order, each
 * `(databaseId, viewId)` pair once. Two blocks of one database showing
 * different views are two entries; callers that need databases dedupe.
 */
export function collectDatabaseMarkers(body: string | null | undefined): DatabaseMarkerRef[] {
  if (!body) return [];
  const refs: DatabaseMarkerRef[] = [];
  for (const match of body.matchAll(DATABASE_MARKER_LINE_RE)) {
    const ref = { databaseId: match[1]!, viewId: match[2] ?? null };
    if (!refs.some((r) => r.databaseId === ref.databaseId && r.viewId === ref.viewId)) refs.push(ref);
  }
  return refs;
}

/** Every database id a body's markers name, in document order, without repeats. */
export function collectDatabaseMarkerIds(body: string | null | undefined): string[] {
  const ids: string[] = [];
  for (const { databaseId } of collectDatabaseMarkers(body)) {
    if (!ids.includes(databaseId)) ids.push(databaseId);
  }
  return ids;
}

export function hasDatabaseMarker(body: string | null | undefined): boolean {
  return collectDatabaseMarkerIds(body).length > 0;
}
