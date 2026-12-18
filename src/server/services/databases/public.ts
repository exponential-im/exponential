/**
 * Databases on a published page (ADR-0078 §4): the tables the public render
 * shows, and a row page's header. Rows read through the saved view, capped
 * like the Markdown projection; a row's title links to its own public URL
 * only while that row is published (it is, whenever its holding page is).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { computedValue, displayValue, rowValues } from "~/lib/databases/display";
import { withFormulaValues } from "~/lib/databases/formula";
import { columnWidth, isStatusColumn } from "~/lib/databases/presentation";
import type { JSONContent } from "@tiptap/core";

import { parseProperties, parseViews, resolveView, visibleProperties, type PropertyDef } from "~/lib/databases/schema";
import { collectDatabaseNodeRefs } from "~/lib/databases/doc";
import type { DatabaseMarkerRef } from "~/lib/databases/marker";
import { buildPublicPagePath } from "~/lib/pages/public-url";
import { publicDatabaseKey } from "~/lib/pages/public-doc";
import type {
  PublicDatabaseCell,
  PublicDatabaseMap,
  PublicDatabasePill,
  PublicDatabaseTable,
} from "~/lib/pages/public-doc";
import { compileRowQuery, type RowQueryRecord } from "./query";
import { loadRowRelations } from "./relations";
import type { RowRelations } from "~/lib/databases/relations";
import { PROJECTION_ROW_LIMIT } from "./projection";

type Db = PrismaClient | Prisma.TransactionClient;

interface PublicRowRecord extends RowQueryRecord {
  isPublic: boolean;
  publicId: string | null;
  publicSlug: string | null;
  relations: RowRelations;
}

/** What a person without a display name is called on a public page. */
export const ANONYMOUS_PERSON_LABEL = "Member";

/**
 * Display names for every person id the tables mention, in one query. This
 * renders on public pages, so a user without a name is not identified by
 * their email (or id) the way the authenticated projection may.
 */
async function personNames(db: Db, ids: Iterable<string>): Promise<(id: string) => string | undefined> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return () => undefined;
  const users = await db.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, name: true },
  });
  const names = new Map(users.map((u) => [u.id, u.name ?? ANONYMOUS_PERSON_LABEL]));
  return (id) => names.get(id) ?? ANONYMOUS_PERSON_LABEL;
}

/**
 * The page's database blocks, projected for the public render: one table per
 * (database, view) pair `doc`'s blocks name — keyed {@link publicDatabaseKey}
 * — each through its view (the first view when the block names none, or a
 * view since deleted). Without a doc, each attached database's first view.
 * The public row page link is built from the row's own
 * `publicSlug`/`publicId`, set by `publishPage` alongside the holder.
 */
export async function publicDatabaseTables(
  db: Db,
  pageId: string,
  doc?: JSONContent | null,
): Promise<PublicDatabaseMap> {
  const databases = await db.pageDatabase.findMany({
    where: { pageId, detachedAt: null },
    select: { id: true, name: true, properties: true, views: true, titlePropertyId: true },
  });
  const tables = new Map<string, PublicDatabaseTable>();
  if (databases.length === 0) return tables;

  const refs: DatabaseMarkerRef[] = doc
    ? collectDatabaseNodeRefs(doc)
    : databases.map((d) => ({ databaseId: d.id, viewId: null }));
  const byId = new Map(databases.map((d) => [d.id, d]));
  /** Block key → the (database, resolved view) whose table it shows. */
  const blockTable = new Map<string, string>();

  const prepared: {
    database: (typeof databases)[number];
    properties: PropertyDef[];
    view: ReturnType<typeof resolveView>;
    rows: PublicRowRecord[];
    tableKey: string;
  }[] = [];
  for (const ref of refs) {
    const database = byId.get(ref.databaseId);
    if (!database) continue;
    const properties = parseProperties(database.properties);
    const view = resolveView(parseViews(database.views), ref.viewId);
    const tableKey = `${database.id}\u0000${view.id}`;
    blockTable.set(publicDatabaseKey(ref.databaseId, ref.viewId), tableKey);
    if (prepared.some((p) => p.tableKey === tableKey)) continue;
    let ids: RowQueryRecord[];
    try {
      ids = await db.$queryRaw<RowQueryRecord[]>(
        compileRowQuery({ databaseId: database.id, properties, view, limit: PROJECTION_ROW_LIMIT, offset: 0 }),
      );
    } catch {
      // A saved filter that no longer compiles must not take the public
      // page down: show the rows unfiltered, as the Markdown projection does.
      ids = await db.$queryRaw<RowQueryRecord[]>(
        compileRowQuery({
          databaseId: database.id,
          properties,
          view: { ...view, sort: undefined, filters: [] },
          limit: PROJECTION_ROW_LIMIT,
          offset: 0,
        }),
      );
    }
    const shown = ids.slice(0, PROJECTION_ROW_LIMIT);
    // The compiled query does not select publish state; one lookup per table.
    const published = await db.knowledgePage.findMany({
      where: { id: { in: shown.map((r) => r.id) }, isPublic: true, publicId: { not: null } },
      select: { id: true, publicId: true, publicSlug: true },
    });
    const publicById = new Map(published.map((p) => [p.id, p]));
    // Relation targets by title only: a public page links nothing it cannot vouch for.
    const relations = await loadRowRelations(db, shown.map((r) => r.id), properties);
    const rows: PublicRowRecord[] = shown.map((row) => ({
      ...row,
      isPublic: publicById.has(row.id),
      publicId: publicById.get(row.id)?.publicId ?? null,
      publicSlug: publicById.get(row.id)?.publicSlug ?? null,
      relations: relations.get(row.id) ?? {},
    }));
    prepared.push({ database, properties, view, rows, tableKey });
  }

  const personIds = new Set<string>();
  for (const { properties, rows } of prepared) {
    const personProps = properties.filter((p) => p.type === "person").map((p) => p.id);
    const showsCreator = properties.some((p) => p.type === "createdBy");
    for (const row of rows) {
      if (showsCreator) personIds.add(row.createdById);
      const values = rowValues(row.properties);
      for (const id of personProps) {
        const value = values[id];
        for (const person of Array.isArray(value) ? value : value ? [String(value)] : []) personIds.add(person);
      }
    }
  }
  const personName = await personNames(db, personIds);

  const byTable = new Map<string, PublicDatabaseTable>();
  for (const { database, properties, view, rows, tableKey } of prepared) {
    const columns = visibleProperties(properties, view);
    const isTitle = (def: PropertyDef) => def.id === database.titlePropertyId || def.type === "title";
    const titleIndex = columns.findIndex(isTitle);
    byTable.set(tableKey, {
      name: database.name,
      columns: columns.map((def) => ({
        name: def.name,
        type: def.type,
        width: columnWidth(def, view),
        ...(isStatusColumn(def) ? { status: true } : {}),
      })),
      ...(titleIndex >= 0 ? { titleIndex } : {}),
      rows: rows.map((row) => {
        const values = withFormulaValues(properties, rowValues(row.properties));
        return {
          cells: columns.map((def): PublicDatabaseCell => {
            if (isTitle(def)) return { text: row.title || "Untitled" };
            if (def.type === "relation") return { text: relationTitles(row.relations[def.id]) };
            const value = computedValue(def, row) ?? values[def.id];
            const text = displayValue(def, value, { personName });
            if (def.type === "select" || def.type === "multiSelect") {
              const pills = chosenOptions(def, value);
              return pills.length > 0 ? { text, pills } : { text };
            }
            if (def.type === "checkbox") return { text, checked: value === true };
            if (def.type === "url" && typeof value === "string") return { text, href: value };
            return { text };
          }),
          ...(row.publicId
            ? { href: buildPublicPagePath(row.publicSlug ?? "", row.publicId) }
            : {}),
        };
      }),
    });
  }
  for (const [blockKey, tableKey] of blockTable) {
    const table = byTable.get(tableKey);
    if (table) tables.set(blockKey, table);
  }
  return tables;
}

/** A published row page's header: label/value pairs for every non-title property. */
export async function publicRowHeader(
  db: Db,
  page: { id: string; databaseId: string | null; properties: unknown; createdAt: Date; updatedAt: Date; createdById: string },
): Promise<{ database: { name: string; pageId: string }; fields: { name: string; value: string }[] } | null> {
  if (!page.databaseId) return null;
  const database = await db.pageDatabase.findUnique({
    where: { id: page.databaseId },
    select: { name: true, pageId: true, properties: true },
  });
  if (!database) return null;
  const properties = parseProperties(database.properties).filter((p) => p.type !== "title");
  const values = withFormulaValues(properties, rowValues(page.properties));
  const ids = new Set<string>();
  for (const def of properties) {
    if (def.type === "createdBy") ids.add(page.createdById);
    if (def.type === "person") {
      const value = values[def.id];
      for (const id of Array.isArray(value) ? value : value ? [String(value)] : []) ids.add(id);
    }
  }
  const personName = await personNames(db, ids);
  const relations = (await loadRowRelations(db, [page.id], properties)).get(page.id) ?? {};
  return {
    database: { name: database.name, pageId: database.pageId },
    fields: properties.map((def) => ({
      name: def.name,
      value:
        def.type === "relation"
          ? relationTitles(relations[def.id])
          : displayValue(def, computedValue(def, page) ?? values[def.id], { personName }),
    })),
  };
}

/** The options a select or multi-select value names, in its order; ids with no option are skipped. */
function chosenOptions(def: PropertyDef, value: unknown): PublicDatabasePill[] {
  const ids = (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === "string");
  return ids.flatMap((id) => {
    const option = def.options?.find((o) => o.id === id);
    return option ? [{ label: option.name, color: option.color }] : [];
  });
}

/** Relation targets as plain text for the public render — titles, no links. */
function relationTitles(targets: RowRelations[string] | undefined): string {
  return (targets ?? []).map((t) => t.title).join(", ");
}
