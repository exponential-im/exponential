import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { Prisma, PrismaClient } from "@prisma/client";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { TEXT_LIMITS, boundedText } from "~/lib/text-limits";
import { databaseMarker } from "~/lib/databases/marker";
import {
  ADDABLE_PROPERTY_TYPES,
  databaseViewSchema,
  databaseViewSettingsSchema,
  defaultTitleProperty,
  findProperty,
  hasOptions,
  mapViews,
  newPropertyId,
  newView,
  normaliseOptions,
  parseProperties,
  parseViews,
  pillColorSchema,
  propertyTypeSchema,
  relationTargetKindSchema,
  resolveView,
  SUPPORTED_VIEW_LAYOUTS,
  unknownPropertyInView,
  viewLayoutSchema,
  visibleProperties,
  type DatabaseView,
  type DatabaseViewSettings,
  type PillColor,
  type PropertyDef,
  type PropertyType,
} from "~/lib/databases/schema";
import type { RowRelations } from "~/lib/databases/relations";
import {
  ensurePageAccess,
  PAGE_ACCESS_SELECT,
} from "~/server/services/pages/access";
import { buildKnowledgePageAccessWhere } from "~/server/services/access";
import { recordPageRevision } from "~/server/services/pages/revisions";
import { publishOnePage } from "~/server/services/pages/publish";
import { getEmbeddingTriggerService } from "~/server/services/embedding/EmbeddingTriggerService";
import { deleteDatabase } from "~/server/services/databases/lifecycle";
import { rowValues } from "~/server/services/databases/projection";
import {
  compileRowQuery,
  compileTotalsQuery,
  isTotalable,
  readTotals,
  cursorFromOffset,
  offsetFromCursor,
  RowQueryError,
  type RowQueryRecord,
} from "~/server/services/databases/query";
import {
  coerceRowValues,
  PropertyValueError,
} from "~/server/services/databases/values";
import {
  loadRowRelations,
  replaceRowRelations,
  reversePropertyFor,
  searchRelationTargets,
} from "~/server/services/databases/relations";
import { withAppendedColumns, withoutProperty } from "~/server/services/databases/schema-edits";
import { inverseProperty } from "~/lib/databases/relations";
import {
  CsvMappingError,
  parseCsv,
  previewCsvRows,
  resolveCsvColumns,
  suggestCsvMapping,
  type CsvMapping,
  type CsvPreviewColumn,
} from "~/lib/databases/csv";
import { resolveOptionNames, resolvePersonEmails } from "~/server/services/databases/csv";
import type { PropertyValue } from "~/lib/databases/properties";
import {
  expandedFormulaSize,
  FormulaError,
  findFormulaCycle,
  MAX_EXPANDED_FORMULA_SIZE,
  formulaReferences,
  formulaText,
  parseFormula,
  withFormulaValues,
} from "~/lib/databases/formula";

/**
 * Databases (ADR-0078): the typed write path for a Database and its Rows.
 * Every procedure resolves access through the **holding page** — a database
 * and its rows have none of their own (§4) — and every write that touches a
 * row's values goes through the property-type registry, so nothing untyped
 * ever lands in `KnowledgePage.properties` (§7). The UI, CLI, MCP and imports
 * all come through here; `page.*` never writes a row's values.
 */

/** A database with the slice of its holding page the access resolver and row creation need. */
const DATABASE_SELECT = {
  id: true,
  pageId: true,
  workspaceId: true,
  name: true,
  properties: true,
  views: true,
  titlePropertyId: true,
  detachedAt: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  page: {
    select: { ...PAGE_ACCESS_SELECT, title: true, includeInSearch: true, isPublic: true },
  },
  /** For the links relation cells carry to row pages. */
  workspace: { select: { slug: true } },
} satisfies Prisma.PageDatabaseSelect;

type DatabaseRow = Prisma.PageDatabaseGetPayload<{ select: typeof DATABASE_SELECT }>;
type Db = PrismaClient | Prisma.TransactionClient;

/** Everything a row read returns: the page's identity plus its typed values. */
const ROW_SELECT = {
  id: true,
  title: true,
  databaseId: true,
  properties: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.KnowledgePageSelect;

type RowRecord = Prisma.KnowledgePageGetPayload<{ select: typeof ROW_SELECT }>;

async function loadDatabase(db: PrismaClient, id: string): Promise<DatabaseRow> {
  const database = await db.pageDatabase.findUnique({
    where: { id },
    select: DATABASE_SELECT,
  });
  if (!database) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Database not found" });
  }
  return database;
}

/**
 * The database as callers see it: parsed definitions and views, the holding
 * page named. `view` is the first view, kept for one release after V5 so SDK
 * and MCP clients from before named views keep working (ADR-0089); it goes
 * in the release after, with a CHANGELOG note.
 */
function presentDatabase(database: DatabaseRow) {
  const { page, properties, views: storedViews, workspace: _workspace, ...rest } = database;
  const views = parseViews(storedViews);
  const definition = parseProperties(properties);
  return {
    ...rest,
    properties: definition.map((def) => presentProperty(def, definition)),
    views,
    /** @deprecated The first of `views`; removed in the release after V5. */
    view: views[0]!,
    page: { id: page.id, title: page.title },
  };
}

/**
 * A row as callers see it: typed values — formula values computed from the
 * others, never stored (ADR-0089 §4) — and its relation targets resolved
 * (empty lists when none).
 */
function presentRow(row: RowRecord, definition: readonly PropertyDef[], relations: RowRelations = {}) {
  const { properties, ...rest } = row;
  return { ...rest, values: withFormulaValues(definition, rowValues(properties)), relations };
}

/** A typed rejection → BAD_REQUEST naming the property; anything else passes through. */
function asTRPCError(error: unknown): never {
  if (error instanceof PropertyValueError || error instanceof RowQueryError) {
    throw new TRPCError({ code: "BAD_REQUEST", message: error.message, cause: error });
  }
  throw error;
}

/**
 * A view's column totals over its filtered set. A total that no longer
 * compiles (its property was retyped) reads as empty rather than failing the
 * whole read.
 */
async function viewTotals(
  db: PrismaClient,
  databaseId: string,
  properties: readonly PropertyDef[],
  view: DatabaseViewSettings,
  spec: { propertyId: string; fn: "count" | "sum" | "avg" | "min" | "max" }[],
): Promise<Record<string, number | null>> {
  const usable = spec.filter(({ propertyId, fn }) => {
    const def = properties.find((p) => p.id === propertyId);
    return def && (fn === "count" || isTotalable(def));
  });
  if (usable.length === 0) return readTotals(spec, undefined);
  try {
    const [row] = await db.$queryRaw<Record<string, unknown>[]>(
      compileTotalsQuery({ databaseId, properties, view }, usable),
    );
    return { ...readTotals(spec, undefined), ...readTotals(usable, row) };
  } catch (error) {
    asTRPCError(error);
  }
}

/** A view to save or query with: every property it names must exist. */
function assertViewResolves(
  properties: readonly PropertyDef[],
  view: DatabaseViewSettings & Partial<DatabaseView>,
): void {
  const unknown = unknownPropertyInView(properties, view);
  if (unknown !== null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `The view names a property this database does not have: "${unknown}"`,
    });
  }
  for (const [propertyId, fn] of Object.entries(view.totals ?? {})) {
    const def = properties.find((p) => p.id === propertyId);
    if (def && fn !== "count" && !isTotalable(def)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `A ${fn} total needs a number or formula property; "${def.name}" is ${def.type}`,
      });
    }
  }
}

/**
 * Column widths for properties that are gone are cosmetic leftovers from
 * before property removal scrubbed them: drop them rather than refuse the
 * whole view a client read and sent back.
 */
function pruneStaleWidths<V extends DatabaseViewSettings>(properties: readonly PropertyDef[], view: V): V {
  if (!view.columnWidths) return view;
  const known = new Set(properties.map((p) => p.id));
  const widths = Object.fromEntries(Object.entries(view.columnWidths).filter(([id]) => known.has(id)));
  return { ...view, columnWidths: widths };
}

/** The view a caller named, or NOT_FOUND. */
function requireView(views: readonly DatabaseView[], viewId: string): DatabaseView {
  const view = views.find((v) => v.id === viewId);
  if (!view) throw new TRPCError({ code: "NOT_FOUND", message: `No view "${viewId}" on this database` });
  return view;
}

/** A layout a view may be saved with today; board and gallery arrive with V7 and V8 (ADR-0089). */
const layoutInput = viewLayoutSchema.refine((layout) => SUPPORTED_VIEW_LAYOUTS.includes(layout), {
  message: "Only table views are supported for now",
});

const viewNameInput = boundedText("View name", TEXT_LIMITS.LABEL, { min: 1 });

const rowValuesInput = z.record(z.string().min(1), z.unknown());

/** A type a caller may change a property to (never title, never relation: a relation is created with its target and keeps it). */
const addableTypeInput = propertyTypeSchema.refine(
  (type): type is PropertyType => ADDABLE_PROPERTY_TYPES.includes(type),
  { message: "A property cannot be given this type here" },
);

/** A type a caller may add: the addable ones, plus `relation` with its target (`title` exists once, from creation). */
const creatableTypeInput = propertyTypeSchema.refine(
  (type): type is PropertyType => type !== "title",
  { message: "A property cannot be given this type here" },
);

/** Formula text as people and agents write it. */
const formulaInput = z.string().trim().min(1).max(2000);

/**
 * `text` parsed against the schema — every `prop("…")` resolved to an id and
 * a number or formula property — and checked for a cycle through `def`.
 * BAD_REQUEST naming the property at fault (ADR-0089 §4).
 */
function parseFormulaOrThrow(text: string, properties: readonly PropertyDef[], def: Pick<PropertyDef, "id" | "name">) {
  try {
    const expression = parseFormula(text, properties.filter((p) => p.id !== def.id));
    const cycle = findFormulaCycle(properties, { id: def.id, name: def.name, expression });
    if (cycle) {
      throw new FormulaError(`The formula would refer to itself through "${cycle}"`, cycle);
    }
    // With the formulas it reads inlined, this is what every sort, filter and total compiles.
    const candidate = [...properties.filter((p) => p.id !== def.id), { ...def, type: "formula" as const, formula: { expression } }];
    if (expandedFormulaSize(expression, candidate) > MAX_EXPANDED_FORMULA_SIZE) {
      throw new FormulaError(
        "The formula is too large once the formulas it reads are included; read fewer formulas, or read each one once",
      );
    }
    return expression;
  } catch (error) {
    if (error instanceof FormulaError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `Formula "${def.name}": ${error.message}`, cause: error });
    }
    throw error;
  }
}

/**
 * Refuse a change to `def` while a formula reads it, naming the formula: its
 * value would go empty on every row without anyone deciding that.
 */
function assertNotReadByFormula(properties: readonly PropertyDef[], def: PropertyDef, change: string): void {
  const reader = properties.find(
    (p) => p.id !== def.id && p.formula && formulaReferences(p.formula.expression).includes(def.id),
  );
  if (reader) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `The formula "${reader.name}" reads "${def.name}"; change the formula before you ${change}`,
    });
  }
}

/** A property as callers see it: a formula also carries its text, with the current names. */
function presentProperty(def: PropertyDef, properties: readonly PropertyDef[]) {
  return def.formula
    ? { ...def, formula: { ...def.formula, text: formulaText(def.formula.expression, properties) } }
    : def;
}

/** A CSV file as text. Two megabytes and two thousand rows is well past what a page's table is for. */
const CSV_MAX_BYTES = 2_000_000;
const CSV_MAX_ROWS = 2_000;
const csvInput = z.string().min(1).max(CSV_MAX_BYTES);

/** Where one CSV column lands: skipped, an existing property, or a new one. */
const csvTargetInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("skip") }),
  z.object({ kind: z.literal("property"), propertyId: z.string().min(1) }),
  z.object({
    kind: z.literal("new"),
    name: boundedText("Name", TEXT_LIMITS.LABEL, { min: 1 }),
    type: propertyTypeSchema,
  }),
]);
const csvMappingInput = z.record(z.string(), csvTargetInput);

/** Where a new relation property points. `ROW` names the related database; the other kinds name a native entity type. */
const relationInput = z.object({
  targetKind: relationTargetKindSchema,
  targetDatabaseId: z.string().optional(),
  /** Whether a cell holds several targets. Default true; the reverse column always does. */
  many: z.boolean().default(true),
});

const optionInput = z.object({
  /** Present when renaming or recolouring an existing option; absent for a new one. */
  id: z.string().optional(),
  name: boundedText("Option", TEXT_LIMITS.LABEL, { min: 1 }),
  color: pillColorSchema.optional(),
});

/**
 * Persist a changed definition and/or views. The only writer of those two
 * columns, so every change passes through the same JSON shapes — and a
 * property change that every view must follow lands in the same row update.
 */
async function writeDefinition(
  db: Db,
  id: string,
  data: { properties?: PropertyDef[]; views?: DatabaseView[]; name?: string },
): Promise<DatabaseRow> {
  return db.pageDatabase.update({
    where: { id },
    data: {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.properties
        ? { properties: data.properties as unknown as Prisma.InputJsonValue }
        : {}),
      ...(data.views ? { views: data.views as unknown as Prisma.InputJsonValue } : {}),
    },
    select: DATABASE_SELECT,
  });
}

function assertUniquePropertyName(
  properties: readonly PropertyDef[],
  name: string,
  exceptId?: string,
): void {
  const wanted = name.trim().toLowerCase();
  const clash = properties.find(
    (p) => p.id !== exceptId && p.name.trim().toLowerCase() === wanted,
  );
  if (clash) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `A property named "${clash.name}" already exists`,
    });
  }
}

function normaliseOptionsOrThrow(
  input: readonly { id?: string; name: string; color?: PillColor }[],
  existing: PropertyDef["options"],
) {
  const { options, duplicateName } = normaliseOptions(input, existing ?? []);
  if (duplicateName !== undefined) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Option "${duplicateName}" is listed twice`,
    });
  }
  return options;
}

/** A Row with its database — the slice `updateRow` / `deleteRow` need. */
const ROW_FOR_WRITE_SELECT = {
  ...ROW_SELECT,
  database: { select: DATABASE_SELECT },
} satisfies Prisma.KnowledgePageSelect;

async function loadRowForWrite(db: PrismaClient, rowId: string) {
  const row = await db.knowledgePage.findUnique({
    where: { id: rowId },
    select: ROW_FOR_WRITE_SELECT,
  });
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Row not found" });
  if (!row.database) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This page is not a row of a database" });
  }
  return { ...row, database: row.database };
}

/**
 * A database's table is part of its holding page's projected body, and a
 * row's values are its own page's header — so every write re-indexes the
 * holding page, and a row write its row too. Debounced inside the service;
 * fire-and-forget, as `page.update` does.
 */
function reindex(db: PrismaClient, holdingPageId: string, rowId?: string): void {
  const embeddings = getEmbeddingTriggerService(db);
  embeddings.triggerPageEmbedding(holdingPageId);
  if (rowId) embeddings.triggerPageEmbedding(rowId);
}

/** A file parsed and its columns resolved against the schema, or BAD_REQUEST saying what is wrong with the mapping. */
function resolveCsv(properties: readonly PropertyDef[], csv: string, mapping: CsvMapping | undefined) {
  const parsed = parseCsv(csv);
  if (parsed.headers.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "The CSV has no header row" });
  }
  if (parsed.rows.length > CSV_MAX_ROWS) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `The CSV has ${parsed.rows.length} rows; import at most ${CSV_MAX_ROWS} at a time`,
    });
  }
  const resolvedMapping = mapping ?? suggestCsvMapping(properties, parsed.headers);
  let columns: CsvPreviewColumn[];
  try {
    columns = resolveCsvColumns(properties, parsed.headers, resolvedMapping);
  } catch (error) {
    if (error instanceof CsvMappingError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: error.message, cause: error });
    }
    throw error;
  }
  return { parsed, mapping: resolvedMapping, columns, preview: previewCsvRows(columns, parsed) };
}

/** The property a caller named, or NOT_FOUND. */
function requireProperty(properties: readonly PropertyDef[], key: string): PropertyDef {
  const def = findProperty(properties, key);
  if (!def) {
    throw new TRPCError({ code: "NOT_FOUND", message: `No property "${key}" on this database` });
  }
  return def;
}

/** The relation cells of one write, each replacing the row's edges under its property (ADR-0078 §3). */
async function writeRelations(
  tx: Db,
  database: { id: string; workspaceId: string },
  userId: string,
  rowId: string,
  properties: readonly PropertyDef[],
  relations: Record<string, string[]>,
): Promise<void> {
  for (const [propertyId, targetIds] of Object.entries(relations)) {
    const def = properties.find((p) => p.id === propertyId);
    if (!def) continue;
    await replaceRowRelations(tx, {
      databaseId: database.id,
      workspaceId: database.workspaceId,
      userId,
      rowId,
      def,
      targetIds,
    });
  }
}

/** One row's resolved relations, for the row a write returns. */
async function rowRelations(
  db: PrismaClient,
  rowId: string,
  properties: readonly PropertyDef[],
  workspaceSlug: string,
): Promise<RowRelations> {
  return (await loadRowRelations(db, [rowId], properties, workspaceSlug)).get(rowId) ?? {};
}

export const databaseRouter = createTRPCRouter({
  /**
   * Create a database on a page, with a title property. The caller then puts
   * the block in the body: the editor inserts the `database` node, the CLI
   * appends `marker` to the Markdown body through `page.update`.
   */
  create: protectedProcedure
    .input(
      z.object({
        pageId: z.string(),
        name: boundedText("Name", TEXT_LIMITS.LABEL, { min: 1 }),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const page = await ctx.db.knowledgePage.findUnique({
        where: { id: input.pageId },
        select: { ...PAGE_ACCESS_SELECT, databaseId: true },
      });
      if (!page) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Page not found" });
      }
      await ensurePageAccess(ctx.db, userId, page, "edit");
      if (page.databaseId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A row page cannot hold a database",
        });
      }

      const title = defaultTitleProperty();
      const created = await ctx.db.pageDatabase.create({
        data: {
          pageId: page.id,
          workspaceId: page.workspaceId,
          name: input.name.trim(),
          properties: [title] as unknown as Prisma.InputJsonValue,
          views: [newView("Table", [title.id])] as unknown as Prisma.InputJsonValue,
          titlePropertyId: title.id,
          createdById: userId,
        },
        select: DATABASE_SELECT,
      });
      return { ...presentDatabase(created), marker: databaseMarker(created.id) };
    }),

  /**
   * The databases a page holds, detached ones included, with row counts —
   * what the CLI lists and what the "Removed databases" row (V2) restores
   * from. A database is detached while its block is out of the body.
   */
  list: protectedProcedure
    .input(z.object({ pageId: z.string() }))
    .query(async ({ ctx, input }) => {
      const page = await ctx.db.knowledgePage.findUnique({
        where: { id: input.pageId },
        select: PAGE_ACCESS_SELECT,
      });
      if (!page) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Page not found" });
      }
      await ensurePageAccess(ctx.db, ctx.session.user.id, page, "view");
      const databases = await ctx.db.pageDatabase.findMany({
        where: { pageId: page.id },
        orderBy: { createdAt: "asc" },
        select: { ...DATABASE_SELECT, _count: { select: { rows: true } } },
      });
      return databases.map(({ _count, ...database }) => ({
        ...presentDatabase(database),
        rowCount: _count.rows,
        marker: databaseMarker(database.id),
      }));
    }),

  /**
   * The attached databases of a workspace the caller can read, named with
   * their holding page — what a relation property may point at.
   */
  listInWorkspace: protectedProcedure
    .input(z.object({ workspaceId: z.string() }))
    .query(async ({ ctx, input }) => {
      const databases = await ctx.db.pageDatabase.findMany({
        where: {
          workspaceId: input.workspaceId,
          detachedAt: null,
          page: {
            AND: [buildKnowledgePageAccessWhere(ctx.session.user.id), { workspaceId: input.workspaceId }],
          },
        },
        orderBy: [{ page: { title: "asc" } }, { createdAt: "asc" }],
        select: { id: true, name: true, page: { select: { id: true, title: true } } },
      });
      return databases.map((d) => ({ id: d.id, name: d.name, page: d.page }));
    }),

  /** One database: its definition, view, row count and holding page. */
  get: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "view");
      const rowCount = await ctx.db.knowledgePage.count({
        where: { databaseId: database.id },
      });
      return { ...presentDatabase(database), rowCount, marker: databaseMarker(database.id) };
    }),

  /**
   * Add a Row: a page belonging to the database, placed where its holding
   * page is (same workspace, project and search inclusion — copied, as
   * duplicate does), with `values` checked against the schema. Keys are
   * property ids or names; the title property becomes the page title.
   */
  createRow: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        values: rowValuesInput.default({}),
        /** Why the row was added — stored on its first revision (ADR-0074). */
        note: boundedText("Note", TEXT_LIMITS.SHORT).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, userId, database.page, "edit");

      const properties = parseProperties(database.properties);
      let coerced;
      try {
        coerced = coerceRowValues(properties, input.values);
      } catch (error) {
        asTRPCError(error);
      }
      const { values, title, relations } = coerced;

      let row;
      try {
        row = await ctx.db.$transaction(async (tx) => {
          const created = await tx.knowledgePage.create({
          data: {
            title: title?.trim() ? title.trim() : "Untitled",
            databaseId: database.id,
            properties: values,
            workspaceId: database.page.workspaceId,
            projectId: database.page.projectId,
            includeInSearch: database.page.includeInSearch,
            createdById: userId,
          },
            select: ROW_SELECT,
          });
          await writeRelations(tx, database, userId, created.id, properties, relations);
          await recordPageRevision(tx, {
            pageId: created.id,
            kind: "create",
            authorId: userId,
            note: input.note,
          });
          return created;
        });
      } catch (error) {
        asTRPCError(error);
      }
      // Rows publish with their holding page (ADR-0078 §4): one added to a
      // page that is already public is public too, with its own URL.
      if (database.page.isPublic && !database.detachedAt) {
        await publishOnePage(ctx.db, row.id);
      }
      reindex(ctx.db, database.pageId, row.id);
      return presentRow(row, properties, await rowRelations(ctx.db, row.id, properties, database.workspace.slug));
    }),

  /**
   * Write some of a Row's values. Keys are property ids or names; a value
   * checked by the registry replaces the cell, `null` clears it, and cells
   * not named are kept — minus any under a property that no longer exists,
   * which this write finally drops. Records a `properties` revision on the
   * row page (ADR-0074): from the table block it folds into the editor's
   * session; from the CLI, MCP or an agent it is its own row.
   */
  updateRow: protectedProcedure
    .input(
      z.object({
        rowId: z.string(),
        values: rowValuesInput,
        note: boundedText("Note", TEXT_LIMITS.SHORT).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const row = await loadRowForWrite(ctx.db, input.rowId);
      await ensurePageAccess(ctx.db, userId, row.database.page, "edit");

      const properties = parseProperties(row.database.properties);
      let coerced;
      try {
        coerced = coerceRowValues(properties, input.values);
      } catch (error) {
        asTRPCError(error);
      }
      const { values, title, relations } = coerced;
      const known = new Set(properties.map((p) => p.id));

      let updated;
      try {
        updated = await ctx.db.$transaction(async (tx) => {
          // Two callers editing different cells must both land: merge against
          // the values as they are *now*, under a row lock, not against the
          // snapshot read before the transaction.
          const [locked] = await tx.$queryRaw<{ properties: Prisma.JsonValue }[]>`
            SELECT "properties" FROM "KnowledgePage" WHERE "id" = ${row.id} FOR UPDATE
          `;
          if (!locked) throw new TRPCError({ code: "NOT_FOUND", message: "Row not found" });
          const merged: Record<string, PropertyValue | null> = {};
          for (const [id, value] of Object.entries(rowValues(locked.properties))) {
            if (known.has(id) && value !== null) merged[id] = value;
          }
          for (const [id, value] of Object.entries(values)) {
            if (value === null) delete merged[id];
            else merged[id] = value;
          }
          const written = await tx.knowledgePage.update({
            where: { id: row.id },
            data: {
              properties: merged,
              ...(title !== undefined ? { title: title.trim() ? title.trim() : "Untitled" } : {}),
            },
            select: ROW_SELECT,
          });
          await writeRelations(tx, row.database, userId, row.id, properties, relations);
          await recordPageRevision(tx, {
            pageId: row.id,
            kind: "properties",
            authorId: userId,
            note: input.note,
            // A browser session is the table block; any token is a write from
            // outside the editor, which never folds (as `page.update` decides).
            fold: ctx.tokenType === undefined,
          });
          return written;
        });
      } catch (error) {
        asTRPCError(error);
      }
      reindex(ctx.db, row.database.pageId, row.id);
      return presentRow(
        updated,
        properties,
        await rowRelations(ctx.db, row.id, properties, row.database.workspace.slug),
      );
    }),

  /**
   * Delete a database and every row with it — the one explicit way rows are
   * destroyed (removing the block only detaches; ADR-0078). Edit access on
   * the holding page.
   */
  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const deleted = await deleteDatabase(ctx.db, database.id);
      reindex(ctx.db, database.pageId);
      return deleted;
    }),

  /** Delete a Row — the page and its chunks in the Knowledge index. */
  deleteRow: protectedProcedure
    .input(z.object({ rowId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const row = await loadRowForWrite(ctx.db, input.rowId);
      await ensurePageAccess(ctx.db, ctx.session.user.id, row.database.page, "edit");
      await ctx.db.knowledgePage.delete({ where: { id: row.id } });
      await getEmbeddingTriggerService(ctx.db).clearPageChunks(row.id);
      reindex(ctx.db, row.database.pageId);
      return { id: row.id, databaseId: row.database.id };
    }),

  /**
   * The database's rows with their typed values through a saved view — the
   * one `viewId` names, else the first — or through `view`, settings the caller passes
   * instead (the table block while a filter is being tried; the CLI's
   * `--sort`/`--filter`). One statement from `compileRowQuery`; `cursor`
   * continues a page. `columns` is the visible property ids in view order;
   * rows still carry every value, hidden ones included, so un-hiding a
   * column needs no refetch.
   */
  listRows: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        /** A named view to read through; absent (or gone) reads the first view. */
        viewId: z.string().optional(),
        /** A whole set of view settings to use instead of any saved view. */
        view: databaseViewSettingsSchema.optional(),
        limit: z.number().int().min(1).max(200).default(50),
        cursor: z.string().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "view");
      const properties = parseProperties(database.properties);
      const saved = resolveView(parseViews(database.views), input.viewId);
      const view = input.view ?? saved;
      if (input.view) assertViewResolves(properties, input.view);
      // Column totals are a setting of the saved view, taken over whatever
      // filters this read uses, across every matching row (ADR-0089 §4).
      const totalsSpec = Object.entries(saved.totals ?? {}).map(([propertyId, fn]) => ({ propertyId, fn }));

      let rows: RowQueryRecord[];
      let offset: number;
      try {
        offset = offsetFromCursor(input.cursor);
        rows = await ctx.db.$queryRaw<RowQueryRecord[]>(
          compileRowQuery({
            databaseId: database.id,
            properties,
            view,
            limit: input.limit,
            offset,
          }),
        );
      } catch (error) {
        asTRPCError(error);
      }
      const hasMore = rows.length > input.limit;
      const slice = hasMore ? rows.slice(0, input.limit) : rows;
      const relations = await loadRowRelations(
        ctx.db,
        slice.map((r) => r.id),
        properties,
        database.workspace.slug,
      );
      return {
        rows: slice.map((row) => presentRow(row, properties, relations.get(row.id))),
        nextCursor: hasMore ? cursorFromOffset(offset + input.limit) : null,
        columns: visibleProperties(properties, view).map((p) => p.id),
        ...(totalsSpec.length ? { totals: await viewTotals(ctx.db, database.id, properties, view, totalsSpec) } : {}),
      };
    }),

  /**
   * A CSV against this database, before anything is created (ADR-0078,
   * V4): the file's columns resolved through `mapping` — or a suggested
   * one, by header name — and every row typed through the registry, with
   * each cell that does not fit named. View access: this writes nothing.
   */
  previewCsv: protectedProcedure
    .input(z.object({ id: z.string(), csv: csvInput, mapping: csvMappingInput.optional() }))
    .query(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "view");
      const properties = parseProperties(database.properties);
      const { parsed, mapping, columns, preview } = resolveCsv(properties, input.csv, input.mapping);
      await resolvePersonEmails(ctx.db, database.workspaceId, columns, preview);
      return {
        headers: parsed.headers,
        mapping,
        columns: columns.map((c) => ({
          header: c.header,
          target: c.target,
          propertyName: c.def?.name ?? null,
          type: c.def?.type ?? null,
        })),
        rows: preview.rows,
        total: parsed.rows.length,
        importable: preview.importable,
        newOptions: preview.newOptions,
      };
    }),

  /**
   * Import a CSV: new columns become properties, then every row with no
   * cell error becomes a Row with a `create` revision, in one transaction;
   * rows with an error are reported and left uncreated. Rows publish with
   * a public holding page as `createRow` does; the holding page re-indexes
   * once (the trigger is debounced).
   */
  commitCsv: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        csv: csvInput,
        mapping: csvMappingInput,
        note: boundedText("Note", TEXT_LIMITS.SHORT).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, userId, database.page, "edit");
      const properties = parseProperties(database.properties);
      const views = parseViews(database.views);
      const { columns, preview } = resolveCsv(properties, input.csv, input.mapping);
      await resolvePersonEmails(ctx.db, database.workspaceId, columns, preview);

      // New columns get real ids now (the preview keyed their cells by
      // name), and select properties — new or existing — get the options
      // the file names that they lack, so every cell resolves to an id.
      const written = new Map<string, PropertyDef>();
      let next = [...properties];
      for (const column of columns) {
        if (!column.def) continue;
        const fresh = preview.newOptions[column.def.id] ?? [];
        const isNew = column.target.kind === "new";
        const base = isNew ? { ...column.def, id: newPropertyId() } : next.find((p) => p.id === column.def!.id)!;
        const def: PropertyDef =
          hasOptions(base.type) && (fresh.length > 0 || isNew)
            ? {
                ...base,
                options: normaliseOptionsOrThrow([...(base.options ?? []), ...fresh.map((name) => ({ name }))], base.options),
              }
            : base;
        written.set(column.def.id, def);
        next = isNew ? [...next, def] : next.map((p) => (p.id === def.id ? def : p));
      }
      const added = [...written.values()].filter((d) => !properties.some((p) => p.id === d.id));
      const changed = added.length > 0 || [...written.values()].some((d) => d !== properties.find((p) => p.id === d.id));
      const importable = preview.rows.filter((row) => row.errors.length === 0);

      const created = await ctx.db.$transaction(async (tx) => {
        if (changed) {
          await writeDefinition(tx, database.id, {
            properties: next,
            views: withAppendedColumns(views, added.map((p) => p.id)),
          });
        }
        const ids: string[] = [];
        for (const row of importable) {
          const values: Record<string, PropertyValue | null> = {};
          for (const [key, value] of Object.entries(resolveOptionNames(written, row.values))) {
            if (value === null || value === undefined) continue;
            values[written.get(key)?.id ?? key] = value as PropertyValue;
          }
          const page = await tx.knowledgePage.create({
            data: {
              title: row.title?.trim() ? row.title.trim() : "Untitled",
              databaseId: database.id,
              properties: values,
              workspaceId: database.page.workspaceId,
              projectId: database.page.projectId,
              includeInSearch: database.page.includeInSearch,
              createdById: userId,
            },
            select: { id: true },
          });
          await recordPageRevision(tx, { pageId: page.id, kind: "create", authorId: userId, note: input.note });
          ids.push(page.id);
        }
        return ids;
      });
      if (database.page.isPublic && !database.detachedAt) {
        for (const id of created) await publishOnePage(ctx.db, id);
      }
      reindex(ctx.db, database.pageId);
      for (const id of created) getEmbeddingTriggerService(ctx.db).triggerPageEmbedding(id);
      return {
        created,
        skipped: preview.rows
          .filter((row) => row.errors.length > 0)
          .map((row) => ({ index: row.index, errors: row.errors })),
        properties: added,
        total: preview.rows.length,
      };
    }),

  /**
   * What a relation cell may be set to: rows of the related database, or
   * entities of the target kind in the workspace, matching `query` by
   * title. Read access on the holding page; the picker's data source.
   */
  searchTargets: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        propertyId: z.string(),
        query: z.string().max(200).default(""),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    )
    .query(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "view");
      const def = requireProperty(parseProperties(database.properties), input.propertyId);
      if (def.type !== "relation") {
        throw new TRPCError({ code: "BAD_REQUEST", message: `"${def.name}" is not a relation` });
      }
      return searchRelationTargets(ctx.db, {
        def,
        workspaceId: database.workspaceId,
        workspaceSlug: database.workspace.slug,
        userId: ctx.session.user.id,
        query: input.query,
        limit: input.limit,
      });
    }),

  /**
   * Rename the database. `view` replaces the **first** view's settings —
   * whole, never merged — and is kept for one release after V5 for clients
   * from before named views; use `updateView` instead. A view that names a
   * property the database does not have is refused rather than trimmed.
   */
  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: boundedText("Name", TEXT_LIMITS.LABEL, { min: 1 }).optional(),
        /** @deprecated Writes the first view; use `updateView`. Removed in the release after V5. */
        view: databaseViewSettingsSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const properties = parseProperties(database.properties);
      let views: DatabaseView[] | undefined;
      if (input.view) {
        const settings = pruneStaleWidths(properties, input.view);
        assertViewResolves(properties, settings);
        // Whole replacement, as before named views: the first view keeps its
        // identity and layout options, but a setting the caller left out
        // (an optional sort or widths) is cleared, not inherited.
        const [first, ...rest] = parseViews(database.views);
        const {
          sort: _sort,
          filters: _filters,
          hiddenPropertyIds: _hidden,
          propertyOrder: _order,
          columnWidths: _widths,
          ...identity
        } = first!;
        views = [{ ...identity, ...settings }, ...rest];
      }
      const updated = await writeDefinition(ctx.db, database.id, {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(views ? { views } : {}),
      });
      reindex(ctx.db, database.pageId);
      return presentDatabase(updated);
    }),

  /**
   * Add a named view (ADR-0089 §1): a copy of `copyFrom` (another view of
   * this database), or an empty table view, with `view` settings laid over
   * it. It goes last. The block that shows it names it in its marker.
   */
  addView: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: viewNameInput,
        layout: layoutInput.optional(),
        copyFrom: z.string().optional(),
        view: databaseViewSettingsSchema.partial().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const properties = parseProperties(database.properties);
      const views = parseViews(database.views);
      const base = input.copyFrom ? requireView(views, input.copyFrom) : null;
      const fresh = newView(input.name.trim(), base ? [] : [...(views[0]?.propertyOrder ?? [])]);
      const added: DatabaseView = {
        ...(base ?? fresh),
        ...Object.fromEntries(Object.entries(input.view ?? {}).filter(([, value]) => value !== undefined)),
        id: fresh.id,
        name: input.name.trim(),
        layout: input.layout ?? base?.layout ?? "table",
      };
      assertViewResolves(properties, added);
      const updated = await writeDefinition(ctx.db, database.id, { views: [...views, added] });
      reindex(ctx.db, database.pageId);
      return { view: added, marker: databaseMarker(database.id, added.id), database: presentDatabase(updated) };
    }),

  /**
   * Change one view: rename it, change its layout, or replace any of its
   * settings. Fields left out keep their value; `sort: null` clears the
   * sort. Every other view is untouched.
   */
  updateView: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        viewId: z.string(),
        patch: z.object({
          name: viewNameInput.optional(),
          layout: layoutInput.optional(),
          sort: databaseViewSettingsSchema.shape.sort.unwrap().nullable().optional(),
          filters: databaseViewSettingsSchema.shape.filters.removeDefault().optional(),
          hiddenPropertyIds: z.string().array().optional(),
          propertyOrder: z.string().array().optional(),
          columnWidths: databaseViewSettingsSchema.shape.columnWidths,
          /** Column totals by property id: count (any column) or sum, avg, min, max (number or formula). */
          totals: databaseViewSchema.shape.totals,
        }),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const properties = parseProperties(database.properties);
      const views = parseViews(database.views);
      const current = requireView(views, input.viewId);
      const { sort, name, ...rest } = input.patch;
      const changes = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
      const next: DatabaseView = pruneStaleWidths(properties, {
        ...current,
        ...changes,
        ...(name !== undefined ? { name: name.trim() } : {}),
        ...(sort !== undefined ? { sort: sort ?? undefined } : {}),
      });
      assertViewResolves(properties, next);
      const updated = await writeDefinition(ctx.db, database.id, {
        views: views.map((view) => (view.id === current.id ? next : view)),
      });
      reindex(ctx.db, database.pageId);
      return { view: next, database: presentDatabase(updated) };
    }),

  /**
   * Remove a view. A block whose marker names it shows the first view from
   * then on (its marker is not rewritten). The last view cannot be removed.
   */
  removeView: protectedProcedure
    .input(z.object({ id: z.string(), viewId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const views = parseViews(database.views);
      const current = requireView(views, input.viewId);
      if (views.length === 1) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A database keeps at least one view" });
      }
      const updated = await writeDefinition(ctx.db, database.id, {
        views: views.filter((view) => view.id !== current.id),
      });
      reindex(ctx.db, database.pageId);
      return presentDatabase(updated);
    }),

  /** Set the view order to `viewIds`, which must name every view once. The first is the default. */
  reorderViews: protectedProcedure
    .input(z.object({ id: z.string(), viewIds: z.string().array().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const views = parseViews(database.views);
      const byId = new Map(views.map((view) => [view.id, view]));
      const unique = new Set(input.viewIds);
      const isPermutation =
        unique.size === input.viewIds.length &&
        unique.size === views.length &&
        input.viewIds.every((id) => byId.has(id));
      if (!isPermutation) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "viewIds must list every view of the database exactly once",
        });
      }
      const updated = await writeDefinition(ctx.db, database.id, {
        views: input.viewIds.map((id) => byId.get(id)!),
      });
      reindex(ctx.db, database.pageId);
      return presentDatabase(updated);
    }),

  /**
   * Add a property. Select options get stable ids and palette colours; the
   * new column goes last in the saved view. `title` exists once from
   * creation. A `relation` to another database of the workspace is two-way
   * (ADR-0078 §5): the other database grows a reverse column in the same
   * transaction, named after this one, so the link reads from both sides.
   * A relation to the database itself, or to a native entity kind (Ticket,
   * Project, Feature, Goal, Key result, Page), is one-way.
   */
  addProperty: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: boundedText("Name", TEXT_LIMITS.LABEL, { min: 1 }),
        type: creatableTypeInput,
        description: boundedText("Description", TEXT_LIMITS.SHORT).optional(),
        options: optionInput.array().optional(),
        relation: relationInput.optional(),
        /** `formula` only: e.g. `prop("Price") * prop("Qty")`, resolved to property ids. */
        formula: formulaInput.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, userId, database.page, "edit");
      const properties = parseProperties(database.properties);
      const views = parseViews(database.views);

      assertUniquePropertyName(properties, input.name);
      if (input.formula !== undefined && input.type !== "formula") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A formula applies to formula properties only" });
      }
      if (input.type === "formula" && input.formula === undefined) {
        throw new TRPCError({ code: "BAD_REQUEST", message: 'A formula property needs its formula, e.g. prop("Price") * prop("Qty")' });
      }
      if (input.options && !hasOptions(input.type)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Options apply to select and multiSelect properties only",
        });
      }
      if (input.relation && input.type !== "relation") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A target applies to relation properties only",
        });
      }

      // The database a ROW relation points at: same workspace, and — since
      // it gains a column — one the caller may edit as well. A native kind
      // names no target here; each cell names its own entity.
      let target: DatabaseRow | null = null;
      let relation: PropertyDef["relation"];
      if (input.type === "relation") {
        if (!input.relation) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "A relation property needs a target" });
        }
        if (input.relation.targetKind === "ROW") {
          if (!input.relation.targetDatabaseId) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "A relation to a database names the database it relates to",
            });
          }
          target = await loadDatabase(ctx.db, input.relation.targetDatabaseId);
          if (target.workspaceId !== database.workspaceId) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "The related database must be in the same workspace",
            });
          }
          if (target.id !== database.id) {
            await ensurePageAccess(ctx.db, userId, target.page, "edit");
          }
          relation = { targetKind: "ROW", targetDatabaseId: target.id, many: input.relation.many };
        } else {
          if (input.relation.targetDatabaseId) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Only a relation to a database names a database",
            });
          }
          relation = { targetKind: input.relation.targetKind, many: input.relation.many };
        }
      }

      const def: PropertyDef = {
        id: newPropertyId(),
        name: input.name.trim(),
        type: input.type,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(hasOptions(input.type)
          ? { options: normaliseOptionsOrThrow(input.options ?? [], []) }
          : {}),
        ...(relation ? { relation } : {}),
      };
      if (input.type === "formula") {
        def.formula = { expression: parseFormulaOrThrow(input.formula!, properties, def) };
      }
      // Every view grows by the new column (an empty order keeps following
      // definition order, so it shows last there anyway).
      const reverse = await ctx.db.$transaction(async (tx) => {
        await writeDefinition(tx, database.id, {
          properties: [...properties, def],
          views: withAppendedColumns(views, [def.id]),
        });
        if (!target || target.id === database.id) return null;
        const targetProperties = parseProperties(target.properties);
        const reverseDef = reversePropertyFor(database, def, targetProperties);
        await writeDefinition(tx, target.id, {
          properties: [...targetProperties, reverseDef],
          views: withAppendedColumns(parseViews(target.views), [reverseDef.id]),
        });
        return { databaseId: target.id, property: reverseDef };
      });
      reindex(ctx.db, database.pageId);
      if (reverse && target) reindex(ctx.db, target.pageId);
      // Only what changed (D-0104): callers re-read the database when they need it.
      return { property: presentProperty(def, [...properties, def]), reverse };
    }),

  /**
   * Rename, describe, retype or re-option a property. Touches the definition
   * only — never a row: a renamed property or option keeps its id, so every
   * stored value still resolves. A property is named by id or by name.
   */
  updateProperty: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        propertyId: z.string(),
        name: boundedText("Name", TEXT_LIMITS.LABEL, { min: 1 }).optional(),
        /** Null clears the description. */
        description: boundedText("Description", TEXT_LIMITS.SHORT).nullish(),
        type: addableTypeInput.optional(),
        /** The full option list; an option left out is removed (rows keep the old id). */
        options: optionInput.array().optional(),
        /** A formula property's new formula, e.g. `prop("Price") * prop("Qty")`. */
        formula: formulaInput.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const properties = parseProperties(database.properties);
      const current = requireProperty(properties, input.propertyId);

      if (input.type !== undefined && input.type !== current.type) {
        if (current.type === "title" || current.type === "relation" || current.type === "formula") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `The ${current.type} property "${current.name}" keeps its type`,
          });
        }
        // A formula reads numbers: a number it reads stays one.
        if (current.type === "number") assertNotReadByFormula(properties, current, "change its type");
      }
      if (input.formula !== undefined && current.type !== "formula") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A formula applies to formula properties only" });
      }
      const nextType = input.type ?? current.type;
      if (input.options && !hasOptions(nextType)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Options apply to select and multiSelect properties only",
        });
      }
      if (input.name !== undefined) {
        assertUniquePropertyName(properties, input.name, current.id);
      }

      const next: PropertyDef = {
        ...current,
        name: input.name?.trim() ?? current.name,
        type: nextType,
      };
      if (input.description !== undefined) {
        if (input.description?.trim()) next.description = input.description.trim();
        else delete next.description;
      }
      if (hasOptions(nextType)) {
        next.options = input.options
          ? normaliseOptionsOrThrow(input.options, current.options)
          : (current.options ?? []);
      } else {
        delete next.options;
      }
      if (input.formula !== undefined) {
        next.formula = { expression: parseFormulaOrThrow(input.formula, properties, next) };
      }

      const written = properties.map((p) => (p.id === current.id ? next : p));
      await writeDefinition(ctx.db, database.id, { properties: written });
      reindex(ctx.db, database.pageId);
      return { property: presentProperty(next, written) };
    }),

  /**
   * Remove a property from the schema and the view. Row values under its id
   * stay where they are — unreachable, and dropped on the next write to that
   * row — so a mistaken removal is undone by adding the id back. A relation
   * is different (ADR-0078 §5): its edges go, and for a two-way relation so
   * does the column on the other database, from whichever side is removed.
   * The title property cannot be removed.
   */
  removeProperty: protectedProcedure
    .input(z.object({ id: z.string(), propertyId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const properties = parseProperties(database.properties);
      const views = parseViews(database.views);
      const def = requireProperty(properties, input.propertyId);
      if (def.type === "title" || def.id === database.titlePropertyId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The title property cannot be removed",
        });
      }
      assertNotReadByFormula(properties, def, "remove it");
      if (def.type !== "relation") {
        await writeDefinition(ctx.db, database.id, withoutProperty(properties, views, def.id));
        reindex(ctx.db, database.pageId);
        return { property: def, reverse: null };
      }

      // The other side of a two-way relation, if it still has its column.
      const otherId = def.relation?.targetDatabaseId;
      const other = otherId && otherId !== database.id ? await loadDatabase(ctx.db, otherId).catch(() => null) : null;
      const inverse = other ? inverseProperty(def, database.id, parseProperties(other.properties)) : undefined;

      await ctx.db.$transaction(async (tx) => {
        await tx.databaseRelation.deleteMany({ where: { databaseId: database.id, propertyId: def.id } });
        await writeDefinition(tx, database.id, withoutProperty(properties, views, def.id));
        if (other && inverse) {
          await tx.databaseRelation.deleteMany({ where: { databaseId: other.id, propertyId: inverse.id } });
          await writeDefinition(
            tx,
            other.id,
            withoutProperty(parseProperties(other.properties), parseViews(other.views), inverse.id),
          );
        }
      });
      reindex(ctx.db, database.pageId);
      if (other && inverse) reindex(ctx.db, other.pageId);
      // The removed property, and the reverse column that went with it.
      return { property: def, reverse: other && inverse ? { databaseId: other.id, property: inverse } : null };
    }),

  /** Set the definition order — and every view's column order — to `propertyIds`, which must name every property once. */
  reorderProperties: protectedProcedure
    .input(z.object({ id: z.string(), propertyIds: z.string().array().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const database = await loadDatabase(ctx.db, input.id);
      await ensurePageAccess(ctx.db, ctx.session.user.id, database.page, "edit");
      const properties = parseProperties(database.properties);
      const views = parseViews(database.views);

      const byId = new Map(properties.map((p) => [p.id, p]));
      const unique = new Set(input.propertyIds);
      const isPermutation =
        unique.size === input.propertyIds.length &&
        unique.size === properties.length &&
        input.propertyIds.every((id) => byId.has(id));
      if (!isPermutation) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "propertyIds must list every property of the database exactly once",
        });
      }
      const updated = await writeDefinition(ctx.db, database.id, {
        properties: input.propertyIds.map((id) => byId.get(id)!),
        views: mapViews(views, (view) => ({ ...view, propertyOrder: [...input.propertyIds] })),
      });
      reindex(ctx.db, database.pageId);
      return presentDatabase(updated);
    }),
});
