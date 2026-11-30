/**
 * The row query compiler (ADR-0078 §6): a database's saved view — sort,
 * filters, cursor — compiled to one parameterised SQL statement over
 * `KnowledgePage`. Raw SQL because Prisma cannot `orderBy` a JSON path; kept
 * pure and in one place so this is the only file that writes SQL for
 * databases. Every value is a bound parameter; property ids are checked
 * against the definition before they reach the statement.
 *
 * Equality and `anyOf` on scalars compile to `properties @> …`, which the
 * GIN index serves; ordering and range filters use `properties ->> id` with
 * a cast per type (numbers numeric, checkboxes boolean, dates as ISO text,
 * which sorts correctly). Casts are guarded by `jsonb_typeof`: a property
 * retyped without rewriting rows (`updateProperty`) may still hold values
 * of the old type, which read as empty rather than failing the statement.
 * Relation values are edges, not JSON (ADR-0078 §5), so their filters are
 * `EXISTS` over `DatabaseRelation` on the row and property. Formula values
 * are never stored (ADR-0089 §4): a formula sorts and filters through
 * {@link formulaSql}, the same arithmetic in SQL.
 */
import { Prisma } from "@prisma/client";

import { MAX_FORMULA_HOPS, type FormulaAst } from "~/lib/databases/formula";
import { validateValue } from "~/lib/databases/properties";
import {
  findProperty,
  type TotalFunction,
  type DatabaseViewSettings,
  type Filter,
  type PropertyDef,
} from "~/lib/databases/schema";

/** A view that names a property the database does not have, or an op its type cannot take. */
export class RowQueryError extends Error {
  constructor(
    message: string,
    public readonly propertyId: string,
  ) {
    super(message);
    this.name = "RowQueryError";
  }
}

export interface RowQueryInput {
  databaseId: string;
  properties: readonly PropertyDef[];
  view: DatabaseViewSettings;
  /** Rows to fetch; the statement asks for one more so the caller can tell if there are more. */
  limit: number;
  offset: number;
}

/** The columns a compiled query selects, in the shape `$queryRaw` returns. */
export interface RowQueryRecord {
  id: string;
  title: string;
  properties: Prisma.JsonValue;
  databaseId: string | null;
  createdById: string;
  createdAt: Date;
  updatedAt: Date;
}

const SELECT = Prisma.sql`SELECT "id", "title", "properties", "databaseId", "createdById", "createdAt", "updatedAt" FROM "KnowledgePage"`;

/** Types whose values are lists in `properties`. */
function isListType(def: PropertyDef): boolean {
  return def.type === "multiSelect" || def.type === "person";
}

/**
 * A formula as numeric SQL (ADR-0089 §4): each number property through the
 * same guarded cast as its column, each formula reference inlined, and
 * division by `NULLIF(…, 0)` so dividing by zero is NULL (an empty cell)
 * rather than an error. NULL in, NULL out — the same as `evaluateFormula`.
 */
export function formulaSql(ast: FormulaAst, properties: readonly PropertyDef[], hops = 0): Prisma.Sql {
  switch (ast.kind) {
    case "num":
      return Prisma.sql`${ast.value}::numeric`;
    case "prop": {
      const def = properties.find((p) => p.id === ast.id);
      if (!def) return Prisma.sql`NULL::numeric`;
      if (def.type === "formula") {
        // Hops into other formulas only (as evaluateFormula); size is capped when a formula is saved.
        if (!def.formula || hops >= MAX_FORMULA_HOPS) return Prisma.sql`NULL::numeric`;
        return formulaSql(def.formula.expression, properties, hops + 1);
      }
      return def.type === "number" ? columnExpr(def, properties) : Prisma.sql`NULL::numeric`;
    }
    case "neg":
      return Prisma.sql`(-${formulaSql(ast.arg, properties, hops)})`;
    case "bin": {
      const left = formulaSql(ast.left, properties, hops);
      const right = formulaSql(ast.right, properties, hops);
      switch (ast.op) {
        case "+":
          return Prisma.sql`(${left} + ${right})`;
        case "-":
          return Prisma.sql`(${left} - ${right})`;
        case "*":
          return Prisma.sql`(${left} * ${right})`;
        case "/":
          return Prisma.sql`(${left} / NULLIF(${right}, 0))`;
      }
    }
  }
}

/** The expression a property reads as, for ordering and range comparison. */
function columnExpr(def: PropertyDef, properties: readonly PropertyDef[]): Prisma.Sql {
  switch (def.type) {
    case "title":
      return Prisma.sql`"title"`;
    case "createdTime":
      return Prisma.sql`"createdAt"`;
    case "lastEditedTime":
      return Prisma.sql`"updatedAt"`;
    case "createdBy":
      return Prisma.sql`"createdById"`;
    // A property retyped from text may still hold text in older rows: cast
    // only values of the right JSON type and read the rest as NULL (empty),
    // so a stale "many" never turns a sort or range filter into a 500.
    case "number":
      return Prisma.sql`(CASE WHEN jsonb_typeof("properties"->${def.id}) = 'number' THEN ("properties"->>${def.id})::numeric END)`;
    case "checkbox":
      return Prisma.sql`(CASE WHEN jsonb_typeof("properties"->${def.id}) = 'boolean' THEN ("properties"->>${def.id})::boolean END)`;
    case "formula":
      return def.formula ? formulaSql(def.formula.expression, properties) : Prisma.sql`NULL::numeric`;
    default:
      return Prisma.sql`"properties"->>${def.id}`;
  }
}

function fail(def: PropertyDef, op: string, why: string): never {
  throw new RowQueryError(`Filter "${op}" on "${def.name}" ${why}`, def.id);
}

/** A filter's value checked by the property's own rules (a select name becomes its id). */
function scalarValue(def: PropertyDef, filter: Filter): string | number | boolean {
  const result = validateValue(def, filter.value);
  if (!result.ok) fail(def, filter.op, result.reason);
  const value = Array.isArray(result.value) ? result.value[0] : result.value;
  if (value === null || value === undefined) fail(def, filter.op, "needs a value");
  return value;
}

/** `properties @> '{"<id>": <json>}'` — the GIN-served containment test. */
function contains(def: PropertyDef, json: unknown): Prisma.Sql {
  return Prisma.sql`"properties" @> ${JSON.stringify({ [def.id]: json })}::jsonb`;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function isEmpty(def: PropertyDef): Prisma.Sql {
  switch (def.type) {
    case "title":
      return Prisma.sql`"title" = ''`;
    case "createdTime":
    case "lastEditedTime":
    case "createdBy":
      return Prisma.sql`FALSE`;
    default:
      // `->>` of a JSON null is SQL NULL; of an empty list it is the text '[]'.
      return Prisma.sql`COALESCE("properties"->>${def.id}, '') IN ('', '[]')`;
  }
}

/** The list a `anyOf` filter carries, each item checked as a value of the property. */
function listValues(def: PropertyDef, filter: Filter): string[] {
  const raw = Array.isArray(filter.value)
    ? filter.value
    : typeof filter.value === "string"
      ? filter.value.split(",")
      : null;
  if (!raw || raw.length === 0) fail(def, filter.op, "needs a list of values");
  return raw.map((item) => {
    const result = validateValue(def, item);
    if (!result.ok) fail(def, filter.op, result.reason);
    const value = Array.isArray(result.value) ? result.value[0] : result.value;
    if (value === null || value === undefined) fail(def, filter.op, "needs a value");
    return String(value);
  });
}

/** `EXISTS` over the row's edges under `def`, optionally to any of `targetIds`. */
function hasEdge(def: PropertyDef, targetIds?: string[]): Prisma.Sql {
  const to = targetIds
    ? Prisma.sql` AND r."targetId" = ANY(${targetIds}::text[])`
    : Prisma.empty;
  return Prisma.sql`EXISTS (SELECT 1 FROM "DatabaseRelation" r WHERE r."rowPageId" = "KnowledgePage"."id" AND r."propertyId" = ${def.id}${to})`;
}

/** A relation takes `anyOf` (and `eq`/`neq` as its one-target forms), `isEmpty` and `isNotEmpty`. */
function compileRelationFilter(def: PropertyDef, filter: Filter): Prisma.Sql {
  switch (filter.op) {
    case "isEmpty":
      return Prisma.sql`NOT ${hasEdge(def)}`;
    case "isNotEmpty":
      return hasEdge(def);
    case "anyOf":
      return hasEdge(def, listValues(def, filter));
    case "eq":
      return hasEdge(def, [String(scalarValue(def, filter))]);
    case "neq":
      return Prisma.sql`NOT ${hasEdge(def, [String(scalarValue(def, filter))])}`;
    default:
      fail(def, filter.op, "is not supported on a relation property");
  }
}

/** A formula filter's number. */
function formulaValue(def: PropertyDef, filter: Filter): number {
  const value = typeof filter.value === "string" ? Number(filter.value.trim()) : filter.value;
  if (typeof value !== "number" || !Number.isFinite(value) || (typeof filter.value === "string" && filter.value.trim() === "")) {
    fail(def, filter.op, "needs a number");
  }
  return value;
}

/** A formula is a computed number: the number comparisons over its SQL, nothing stored to contain. */
function compileFormulaFilter(def: PropertyDef, filter: Filter, properties: readonly PropertyDef[]): Prisma.Sql {
  const expr = columnExpr(def, properties);
  switch (filter.op) {
    case "isEmpty":
      return Prisma.sql`(${expr}) IS NULL`;
    case "isNotEmpty":
      return Prisma.sql`(${expr}) IS NOT NULL`;
    case "eq":
      return Prisma.sql`(${expr}) = ${formulaValue(def, filter)}::numeric`;
    case "neq":
      return Prisma.sql`(${expr}) IS DISTINCT FROM ${formulaValue(def, filter)}::numeric`;
    case "gt":
      return Prisma.sql`(${expr}) > ${formulaValue(def, filter)}::numeric`;
    case "lt":
      return Prisma.sql`(${expr}) < ${formulaValue(def, filter)}::numeric`;
    default:
      fail(def, filter.op, "is not supported on a formula property");
  }
}

function compileFilter(def: PropertyDef, filter: Filter, properties: readonly PropertyDef[]): Prisma.Sql {
  if (def.type === "relation") return compileRelationFilter(def, filter);
  if (def.type === "formula") return compileFormulaFilter(def, filter, properties);
  const computed =
    def.type === "createdTime" || def.type === "lastEditedTime" || def.type === "createdBy";
  switch (filter.op) {
    case "isEmpty":
      return isEmpty(def);
    case "isNotEmpty":
      return Prisma.sql`NOT (${isEmpty(def)})`;
    case "eq":
    case "neq": {
      let test: Prisma.Sql;
      if (def.type === "title") {
        test = Prisma.sql`"title" = ${scalarValue(def, filter)}`;
      } else if (def.type === "createdBy") {
        test = Prisma.sql`"createdById" = ${String(filter.value)}`;
      } else if (computed) {
        fail(def, filter.op, "is not supported on a time property; use before or after");
      } else if (isListType(def)) {
        test = contains(def, [scalarValue(def, filter)]);
      } else {
        test = contains(def, scalarValue(def, filter));
      }
      return filter.op === "eq" ? test : Prisma.sql`NOT (${test})`;
    }
    case "contains": {
      if (isListType(def)) return contains(def, [scalarValue(def, filter)]);
      if (def.type === "number" || def.type === "checkbox" || computed) {
        fail(def, filter.op, `is not supported on a ${def.type} property`);
      }
      if (typeof filter.value !== "string" || filter.value === "") {
        fail(def, filter.op, "needs text");
      }
      const pattern = `%${escapeLike(filter.value)}%`;
      return def.type === "title"
        ? Prisma.sql`"title" ILIKE ${pattern}`
        : Prisma.sql`"properties"->>${def.id} ILIKE ${pattern}`;
    }
    case "gt":
    case "lt":
    case "before":
    case "after": {
      const greater = filter.op === "gt" || filter.op === "after";
      if (def.type === "createdTime" || def.type === "lastEditedTime") {
        const at = new Date(String(filter.value));
        if (Number.isNaN(at.getTime())) fail(def, filter.op, "needs an ISO date");
        return greater
          ? Prisma.sql`${columnExpr(def, properties)} > ${at}`
          : Prisma.sql`${columnExpr(def, properties)} < ${at}`;
      }
      if (def.type !== "number" && def.type !== "date") {
        fail(def, filter.op, `is not supported on a ${def.type} property`);
      }
      const value = scalarValue(def, filter);
      return greater
        ? Prisma.sql`${columnExpr(def, properties)} > ${value}`
        : Prisma.sql`${columnExpr(def, properties)} < ${value}`;
    }
    case "anyOf": {
      const values = listValues(def, filter);
      if (def.type === "title") return Prisma.sql`"title" = ANY(${values}::text[])`;
      if (def.type === "createdBy") return Prisma.sql`"createdById" = ANY(${values}::text[])`;
      if (computed) fail(def, filter.op, "is not supported on a time property");
      // A list cell matches when it holds any of the ids; a scalar when it is one of them.
      return isListType(def)
        ? Prisma.sql`"properties"->${def.id} ?| ${values}::text[]`
        : Prisma.sql`"properties"->>${def.id} = ANY(${values}::text[])`;
    }
  }
}

/**
 * The statement for one page of rows. Throws {@link RowQueryError} when the
 * view names an unknown property or an op the property's type cannot take —
 * the router turns that into BAD_REQUEST naming the property.
 */
export function compileRowQuery(input: RowQueryInput): Prisma.Sql {
  const where = compileWhere(input);

  const order: Prisma.Sql[] = [];
  if (input.view.sort) {
    const def = findProperty(input.properties, input.view.sort.propertyId);
    if (!def) {
      throw new RowQueryError(
        `Sort names a property this database does not have: "${input.view.sort.propertyId}"`,
        input.view.sort.propertyId,
      );
    }
    order.push(
      input.view.sort.direction === "desc"
        ? Prisma.sql`${columnExpr(def, input.properties)} DESC NULLS LAST`
        : Prisma.sql`${columnExpr(def, input.properties)} ASC NULLS LAST`,
    );
  }
  // Creation order is the default and the tie-break, so paging is stable.
  order.push(Prisma.sql`"createdAt" ASC`, Prisma.sql`"id" ASC`);

  return Prisma.sql`${SELECT} WHERE ${where} ORDER BY ${Prisma.join(order, ", ")} LIMIT ${input.limit + 1} OFFSET ${input.offset}`;
}

/** The WHERE clause a view's filters compile to — shared by the row page and the totals. */
function compileWhere(input: Pick<RowQueryInput, "databaseId" | "properties" | "view">): Prisma.Sql {
  const where: Prisma.Sql[] = [Prisma.sql`"databaseId" = ${input.databaseId}`];
  for (const filter of input.view.filters) {
    const def = findProperty(input.properties, filter.propertyId);
    if (!def) {
      throw new RowQueryError(
        `Filter names a property this database does not have: "${filter.propertyId}"`,
        filter.propertyId,
      );
    }
    where.push(compileFilter(def, filter, input.properties));
  }
  return Prisma.join(where, " AND ");
}

export type { TotalFunction } from "~/lib/databases/schema";

/** The types sum, average, minimum and maximum apply to; count applies to any. */
export function isTotalable(def: PropertyDef): boolean {
  return def.type === "number" || def.type === "formula";
}

/**
 * One aggregate statement for a view's column totals (ADR-0089 §4) over the
 * **filtered set** — every row the view's filters match, not just a loaded
 * page. `count` counts those rows; the others aggregate the column (a
 * formula through {@link formulaSql}), ignoring empty cells. Columns come
 * back as `t0`, `t1`, … in the order of `totals`.
 */
export function compileTotalsQuery(
  input: Pick<RowQueryInput, "databaseId" | "properties" | "view">,
  totals: readonly { propertyId: string; fn: TotalFunction }[],
): Prisma.Sql {
  const columns = totals.map(({ propertyId, fn }, index) => {
    const alias = Prisma.raw(`"t${index}"`);
    if (fn === "count") return Prisma.sql`count(*)::numeric AS ${alias}`;
    const def = findProperty(input.properties, propertyId);
    if (!def) {
      throw new RowQueryError(`Total names a property this database does not have: "${propertyId}"`, propertyId);
    }
    if (!isTotalable(def)) {
      throw new RowQueryError(`Total "${fn}" on "${def.name}" needs a number or formula property`, def.id);
    }
    const expr = columnExpr(def, input.properties);
    const aggregate = { sum: Prisma.raw("sum"), avg: Prisma.raw("avg"), min: Prisma.raw("min"), max: Prisma.raw("max") }[fn];
    return Prisma.sql`${aggregate}(${expr})::numeric AS ${alias}`;
  });
  if (columns.length === 0) return Prisma.sql`SELECT 1 AS "t0" WHERE FALSE`;
  return Prisma.sql`SELECT ${Prisma.join(columns, ", ")} FROM "KnowledgePage" WHERE ${compileWhere(input)}`;
}

/** The totals statement's single row, read into numbers by property id (null: nothing to total). */
export function readTotals(
  totals: readonly { propertyId: string }[],
  row: Record<string, unknown> | undefined,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  totals.forEach(({ propertyId }, index) => {
    const raw = row?.[`t${index}`];
    // Postgres numeric arrives as a Prisma Decimal (or a string from a mock); both print as the number.
    const value =
      raw === null || raw === undefined
        ? null
        : typeof raw === "number"
          ? raw
          : Number(typeof raw === "string" ? raw : (raw as { toString(): string }).toString());
    out[propertyId] = value === null || !Number.isFinite(value) ? null : Math.round(value * 1e10) / 1e10;
  });
  return out;
}

/**
 * Paging cursors are the offset into the sorted, filtered set — opaque to
 * callers, good enough for "load more" on a table; a keyset over an arbitrary
 * JSON sort key with nulls is not worth its weight here.
 */
export function offsetFromCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RowQueryError(`Invalid cursor "${cursor}"`, "");
  }
  return offset;
}

export function cursorFromOffset(offset: number): string {
  return String(offset);
}
