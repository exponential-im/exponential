/**
 * Formula columns in the row query compiler (ADR-0089 §4, V9): a formula
 * sorts and filters through the same arithmetic in SQL, over the guarded
 * numeric casts number columns use, never through a stored value.
 */
import { describe, expect, it } from "vitest";

import { compileRowQuery, RowQueryError } from "../query";
import { emptyView, type DatabaseView, type PropertyDef } from "~/lib/databases/schema";

const TITLE = "p_title";
const PRICE = "p_price";
const QTY = "p_qty";
const TOTAL = "p_total";
const PER = "p_per";

const properties: PropertyDef[] = [
  { id: TITLE, name: "Name", type: "title" },
  { id: PRICE, name: "Price", type: "number" },
  { id: QTY, name: "Qty", type: "number" },
  {
    id: TOTAL,
    name: "Total",
    type: "formula",
    formula: { expression: { kind: "bin", op: "*", left: { kind: "prop", id: PRICE }, right: { kind: "prop", id: QTY } } },
  },
  {
    id: PER,
    name: "Per",
    type: "formula",
    formula: {
      expression: { kind: "bin", op: "/", left: { kind: "prop", id: TOTAL }, right: { kind: "neg", arg: { kind: "prop", id: QTY } } },
    },
  },
];

/** The guarded numeric read of a number property, as parameters n and n+1. */
function cast(n: number): string {
  const a = "$" + String(n);
  const b = "$" + String(n + 1);
  return `(CASE WHEN jsonb_typeof("properties"->${a}) = 'number' THEN ("properties"->>${b})::numeric END)`;
}

function run(view: Partial<DatabaseView>, defs: PropertyDef[] = properties) {
  return compileRowQuery({ databaseId: "db1", properties: defs, view: { ...emptyView(), ...view }, limit: 50, offset: 0 });
}

describe("formula columns in compileRowQuery", () => {
  it("sorts by the formula's arithmetic, inlining a referenced formula and dividing with NULLIF", () => {
    const q = run({ sort: { propertyId: PER, direction: "desc" } });
    expect(q.text).toContain(`ORDER BY ((${cast(2)} * ${cast(4)}) / NULLIF((-${cast(6)}), 0)) DESC NULLS LAST`);
    expect(q.values.slice(1, 7)).toEqual([PRICE, PRICE, QTY, QTY, QTY, QTY]);
  });

  it("filters with the number ops; isEmpty is a NULL result; a number literal is a bound numeric", () => {
    const gt = run({ filters: [{ propertyId: TOTAL, op: "gt", value: "100" }] });
    expect(gt.text).toContain(`WHERE "databaseId" = $1 AND ((${cast(2)} * ${cast(4)})) > $6::numeric`);
    expect(gt.values[5]).toBe(100);
    expect(run({ filters: [{ propertyId: TOTAL, op: "isEmpty" }] }).text).toContain(`((${cast(2)} * ${cast(4)})) IS NULL`);
    expect(run({ filters: [{ propertyId: TOTAL, op: "neq", value: 5 }] }).text).toContain("IS DISTINCT FROM $6::numeric");

    const tax: PropertyDef = {
      id: "p_tax",
      name: "Tax",
      type: "formula",
      formula: { expression: { kind: "bin", op: "*", left: { kind: "prop", id: PRICE }, right: { kind: "num", value: 0.2 } } },
    };
    const literal = run({ sort: { propertyId: "p_tax", direction: "asc" } }, [...properties, tax]);
    expect(literal.text).toContain(`(${cast(2)} * $4::numeric)`);
    expect(literal.values[3]).toBe(0.2);
  });

  it("refuses text ops and a value that is not a number, naming the property", () => {
    expect(() => run({ filters: [{ propertyId: TOTAL, op: "contains", value: "1" }] })).toThrow(
      /"Total" is not supported on a formula property/,
    );
    expect(() => run({ filters: [{ propertyId: TOTAL, op: "gt", value: "lots" }] })).toThrow(/"Total" needs a number/);
    expect(() => run({ filters: [{ propertyId: TOTAL, op: "gt", value: "lots" }] })).toThrow(RowQueryError);
  });
});
