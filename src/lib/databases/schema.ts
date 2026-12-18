import { z } from "zod";

import type { FormulaAst } from "./formula";

/**
 * The shape of a Database's schema and named views (ADR-0078, ADR-0089), as
 * stored in `PageDatabase.properties` and `PageDatabase.views`. Shared by the server
 * (validation, the row query compiler, the Markdown projection) and the client
 * (the table block), so the two can never disagree on what a property is.
 *
 * Ids — of properties and of select options — are minted once and never
 * reused. Rows key their values by property id, so renaming a property or an
 * option touches only these definitions, never a row.
 */

export const PROPERTY_TYPES = [
  "title",
  "text",
  "number",
  "select",
  "multiSelect",
  "date",
  "checkbox",
  "url",
  "person",
  "relation",
  "createdTime",
  "lastEditedTime",
  "createdBy",
  "formula",
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];
export const propertyTypeSchema = z.enum(PROPERTY_TYPES);

/**
 * Never written: derived from the row page itself (`createdAt`, `updatedAt`,
 * `createdById`), or computed from the row's other values (`formula`).
 */
export const COMPUTED_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  "createdTime",
  "lastEditedTime",
  "createdBy",
  "formula",
]);

/**
 * Select-option colours are Mantine palette names, resolved through the list
 * pages' `pillTint` — never hex — so a theme change restyles every database.
 */
export const PILL_COLORS = [
  "gray",
  "red",
  "pink",
  "grape",
  "violet",
  "indigo",
  "blue",
  "cyan",
  "teal",
  "green",
  "lime",
  "yellow",
  "orange",
] as const;
export type PillColor = (typeof PILL_COLORS)[number];
export const pillColorSchema = z.enum(PILL_COLORS);

export const RELATION_TARGET_KINDS = [
  "ROW",
  "TICKET",
  "PROJECT",
  "FEATURE",
  "GOAL",
  "KEY_RESULT",
  "PAGE",
] as const;
export type RelationTargetKind = (typeof RELATION_TARGET_KINDS)[number];
export const relationTargetKindSchema = z.enum(RELATION_TARGET_KINDS);

export const selectOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(200),
  color: pillColorSchema,
});
export type SelectOption = z.infer<typeof selectOptionSchema>;

export const relationConfigSchema = z.object({
  targetKind: relationTargetKindSchema,
  /** The other database, for `ROW` targets only. */
  targetDatabaseId: z.string().optional(),
  /** Set on the auto-created reverse column of a two-way database relation. */
  inverseOf: z
    .object({ databaseId: z.string(), propertyId: z.string() })
    .optional(),
  many: z.boolean(),
});
export type RelationConfig = z.infer<typeof relationConfigSchema>;

/** A parsed formula: numbers, property ids, unary minus and + - * / (ADR-0089 §4). */
export const formulaAstSchema: z.ZodType<FormulaAst> = z.lazy(() =>
  z.union([
    z.object({ kind: z.literal("num"), value: z.number().finite() }),
    z.object({ kind: z.literal("prop"), id: z.string().min(1) }),
    z.object({ kind: z.literal("neg"), arg: formulaAstSchema }),
    z.object({
      kind: z.literal("bin"),
      op: z.enum(["+", "-", "*", "/"]),
      left: formulaAstSchema,
      right: formulaAstSchema,
    }),
  ]),
);

export const propertyDefSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(200),
  type: propertyTypeSchema,
  description: z.string().trim().max(2000).optional(),
  /** `select` / `multiSelect` only. */
  options: selectOptionSchema.array().optional(),
  /** `relation` only. */
  relation: relationConfigSchema.optional(),
  /** `formula` only: the expression, by property id (rendered with current names by `formulaText`). */
  formula: z.object({ expression: formulaAstSchema }).optional(),
});
export type PropertyDef = z.infer<typeof propertyDefSchema>;

export const FILTER_OPS = [
  "eq",
  "neq",
  "contains",
  "isEmpty",
  "isNotEmpty",
  "gt",
  "lt",
  "before",
  "after",
  "anyOf",
] as const;
export type FilterOp = (typeof FILTER_OPS)[number];
export const filterOpSchema = z.enum(FILTER_OPS);

export const filterSchema = z.object({
  propertyId: z.string().min(1),
  op: filterOpSchema,
  value: z.unknown().optional(),
});
export type Filter = z.infer<typeof filterSchema>;

/**
 * What a view shows: sort, filters, hidden columns, column order and widths.
 * The part of a view the row query and the table read; also what a caller
 * passes as a one-off override (`listRows {view}`) without saving it.
 */
export const databaseViewSettingsSchema = z.object({
  sort: z
    .object({
      propertyId: z.string().min(1),
      direction: z.enum(["asc", "desc"]),
    })
    .optional(),
  filters: filterSchema.array().default([]),
  hiddenPropertyIds: z.string().array().default([]),
  /** Column order by property id; properties missing here follow in definition order. */
  propertyOrder: z.string().array().default([]),
  /** Column widths in px by property id, for the table block; absent columns size themselves. */
  columnWidths: z.record(z.string(), z.number().int().min(40).max(1200)).optional(),
});
export type DatabaseViewSettings = z.infer<typeof databaseViewSettingsSchema>;

/** Every layout a view may name (ADR-0089 §2). Board and gallery arrive with V7 and V8. */
export const VIEW_LAYOUTS = ["table", "board", "gallery"] as const;
export type ViewLayout = (typeof VIEW_LAYOUTS)[number];
export const viewLayoutSchema = z.enum(VIEW_LAYOUTS);
/** The layouts a view may be saved with today. */
export const SUPPORTED_VIEW_LAYOUTS: readonly ViewLayout[] = ["table"];

export const TOTAL_FUNCTIONS = ["count", "sum", "avg", "min", "max"] as const;
/** A column total: count (any column) or sum, avg, min, max (a number or formula). */
export type TotalFunction = (typeof TOTAL_FUNCTIONS)[number];

/**
 * One named view of a database (ADR-0089 §1): its own layout plus the
 * settings above. A database has one or more; each block on the holding
 * page shows one. `groupBy`, `gallery` and `totals` are read from V7, V8
 * and V9 on and ignored until then.
 */
export const databaseViewSchema = databaseViewSettingsSchema.extend({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().trim().min(1).max(200),
  layout: viewLayoutSchema.default("table"),
  groupBy: z.object({ propertyId: z.string().min(1) }).optional(),
  gallery: z.object({ coverPropertyId: z.string().min(1).optional() }).optional(),
  totals: z.record(z.string(), z.enum(TOTAL_FUNCTIONS)).optional(),
});
export type DatabaseView = z.infer<typeof databaseViewSchema>;

/** A database's views: at least one, ids unique. The first is the default. */
export const databaseViewsSchema = databaseViewSchema
  .array()
  .min(1)
  .refine((views) => new Set(views.map((v) => v.id)).size === views.length, {
    message: "View ids must be unique",
  });

/** Stored JSON → property definitions. Throws on a malformed column; the write path never stores one. */
export function parseProperties(json: unknown): PropertyDef[] {
  return propertyDefSchema.array().parse(json);
}

/** The id a legacy single view reads with; never minted, so it cannot clash. */
export const LEGACY_VIEW_ID = "default";

/**
 * Stored JSON → views. An array is the V5 shape; a single object (a legacy
 * `view`, or a client from before V5) reads as one view named "Table"; null
 * reads as one empty view.
 */
export function parseViews(json: unknown): DatabaseView[] {
  if (Array.isArray(json)) return databaseViewsSchema.parse(json);
  const settings = databaseViewSettingsSchema.parse(json ?? {});
  return [{ ...settings, id: LEGACY_VIEW_ID, name: "Table", layout: "table" }];
}

/** The view `viewId` names, or the first view when it is absent or gone (a deleted view). */
export function resolveView(views: readonly DatabaseView[], viewId?: string | null): DatabaseView {
  return (viewId ? views.find((v) => v.id === viewId) : undefined) ?? views[0]!;
}

/** View settings with no sort, filters or hidden columns. */
export function emptyView(propertyOrder: string[] = []): DatabaseViewSettings {
  return { filters: [], hiddenPropertyIds: [], propertyOrder };
}

/** A fresh table view with no sort or filters. */
export function newView(name = "Table", propertyOrder: string[] = []): DatabaseView {
  return {
    id: newPropertyId(),
    name,
    layout: "table",
    filters: [],
    hiddenPropertyIds: [],
    propertyOrder,
  };
}

/** A name for a new view of `layout` that no view has yet: "Table", "Table 2", … */
export function nextViewName(views: readonly { name: string }[], base: string): string {
  const taken = new Set(views.map((v) => v.name.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Apply `fn` to every view — a property change that every view must follow. */
export function mapViews(
  views: readonly DatabaseView[],
  fn: (view: DatabaseView) => DatabaseViewSettings,
): DatabaseView[] {
  return views.map((view) => ({ ...view, ...fn(view) }));
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 12;

/**
 * A fresh property / option id. Lowercase alphanumeric so it is safe inside a
 * Markdown marker, a CLI flag and a JSON path alike. Uses the platform CSPRNG
 * (browser and Node both expose `globalThis.crypto`).
 */
export function newPropertyId(): string {
  const bytes = new Uint8Array(ID_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let id = "";
  for (const byte of bytes) id += ID_ALPHABET[byte % ID_ALPHABET.length];
  return id;
}

/** Select options use the same id shape as properties. */
export const newOptionId = newPropertyId;

/** The property every new database starts with; its value is the row page's title. */
export function defaultTitleProperty(): PropertyDef {
  return { id: newPropertyId(), name: "Name", type: "title" };
}

/**
 * The types a caller may add, or change a property to. `title` exists once
 * per database from creation; `relation` is added through its own path (V3);
 * `formula` is added with its expression and keeps its type (V9).
 */
export const ADDABLE_PROPERTY_TYPES: readonly PropertyType[] = PROPERTY_TYPES.filter(
  (type) => type !== "title" && type !== "relation" && type !== "formula",
);

/** Types that carry select options. */
export function hasOptions(type: PropertyType): boolean {
  return type === "select" || type === "multiSelect";
}

/**
 * Give every option an id and a colour. Options arriving with an id keep it
 * (a rename or recolour); new ones are minted, cycling through the palette
 * after the ones already taken. Names must be unique within the property.
 */
export function normaliseOptions(
  input: readonly { id?: string; name: string; color?: PillColor }[],
  existing: readonly SelectOption[] = [],
): { options: SelectOption[]; duplicateName?: string } {
  const byId = new Map(existing.map((o) => [o.id, o]));
  const seen = new Set<string>();
  const options: SelectOption[] = [];
  let paletteCursor = existing.length;
  for (const raw of input) {
    const name = raw.name.trim();
    const key = name.toLowerCase();
    if (seen.has(key)) return { options: [], duplicateName: name };
    seen.add(key);
    const current = raw.id ? byId.get(raw.id) : undefined;
    const color =
      raw.color ?? current?.color ?? PILL_COLORS[paletteCursor++ % PILL_COLORS.length]!;
    options.push({ id: current?.id ?? newOptionId(), name, color });
  }
  return { options };
}

/**
 * The property a caller named — by id first, then by name (case-insensitive,
 * trimmed). The CLI's `--set Status=Tracked` arrives as a name; the table
 * block sends ids. Undefined when nothing matches or the name is ambiguous.
 */
export function findProperty(
  properties: readonly PropertyDef[],
  key: string,
): PropertyDef | undefined {
  const byId = properties.find((p) => p.id === key);
  if (byId) return byId;
  const wanted = key.trim().toLowerCase();
  const byName = properties.filter((p) => p.name.trim().toLowerCase() === wanted);
  return byName.length === 1 ? byName[0] : undefined;
}

/**
 * The first property id a view mentions that the database does not have, or
 * null when every reference resolves. A view is saved whole, so one stale id
 * rejects the whole write rather than being silently dropped.
 */
export function unknownPropertyInView(
  properties: readonly PropertyDef[],
  view: DatabaseViewSettings & Partial<Pick<DatabaseView, "groupBy" | "gallery" | "totals">>,
): string | null {
  const known = new Set(properties.map((p) => p.id));
  const referenced = [
    ...(view.sort ? [view.sort.propertyId] : []),
    ...view.filters.map((f) => f.propertyId),
    ...view.hiddenPropertyIds,
    ...view.propertyOrder,
    ...Object.keys(view.columnWidths ?? {}),
    ...(view.groupBy ? [view.groupBy.propertyId] : []),
    ...(view.gallery?.coverPropertyId ? [view.gallery.coverPropertyId] : []),
    ...Object.keys(view.totals ?? {}),
  ];
  return referenced.find((id) => !known.has(id)) ?? null;
}

/**
 * The columns a table shows, in display order: `view.propertyOrder` first,
 * then any property it does not mention in definition order, minus the hidden
 * ones. Ids in the view that no longer exist are ignored.
 */
export function visibleProperties(
  properties: readonly PropertyDef[],
  view: DatabaseViewSettings,
): PropertyDef[] {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const hidden = new Set(view.hiddenPropertyIds);
  const ordered: PropertyDef[] = [];
  const seen = new Set<string>();
  for (const id of view.propertyOrder) {
    const def = byId.get(id);
    if (def && !seen.has(id)) {
      ordered.push(def);
      seen.add(id);
    }
  }
  for (const def of properties) {
    if (!seen.has(def.id)) ordered.push(def);
  }
  return ordered.filter((def) => !hidden.has(def.id));
}
