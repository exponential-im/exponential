/**
 * Column totals (ADR-0089 §4, V9): one aggregate statement over the view's
 * filtered set, a formula through the same SQL as its column.
 */
import { describe, expect, it } from "vitest";

import { compileTotalsQuery, readTotals, RowQueryError } from "../query";
import { renderDatabaseTable } from "../projection";
import { emptyView, type PropertyDef } from "~/lib/databases/schema";

const TITLE = "p_title";
const PRICE = "p_price";
const NOTE = "p_note";
const TOTAL = "p_total";
const properties: PropertyDef[] = [
  { id: TITLE, name: "Name", type: "title" },
  { id: PRICE, name: "Price", type: "number" },
  { id: NOTE, name: "Note", type: "text" },
  {
    id: TOTAL,
    name: "Total",
    type: "formula",
    formula: { expression: { kind: "bin", op: "*", left: { kind: "prop", id: PRICE }, right: { kind: "num", value: 2 } } },
  },
];

describe("compileTotalsQuery", () => {
  it("aggregates each column over the same WHERE as the rows, count as count(*)", () => {
    const q = compileTotalsQuery(
      { databaseId: "db1", properties, view: { ...emptyView(), filters: [{ propertyId: NOTE, op: "isNotEmpty" }] } },
      [
        { propertyId: TITLE, fn: "count" },
        { propertyId: PRICE, fn: "sum" },
        { propertyId: TOTAL, fn: "avg" },
      ],
    );
    expect(q.text).toMatch(/^SELECT count\(\*\)::numeric AS "t0", sum\(\(CASE WHEN .*\)\)::numeric AS "t1", avg\(\(.* \* \$\d+::numeric\)\)::numeric AS "t2" FROM "KnowledgePage" WHERE "databaseId" = \$6 AND NOT \(COALESCE/);
    expect(q.values[5]).toBe("db1");
    // No LIMIT: every matching row counts, not just a loaded page.
    expect(q.text).not.toContain("LIMIT");
  });

  it("refuses a sum over a property that is not a number or formula, naming it", () => {
    expect(() =>
      compileTotalsQuery({ databaseId: "db1", properties, view: emptyView() }, [{ propertyId: NOTE, fn: "sum" }]),
    ).toThrow(RowQueryError);
  });

  it("readTotals turns the aggregate row into numbers by property id; nothing to total is null", () => {
    const spec = [{ propertyId: PRICE }, { propertyId: TOTAL }, { propertyId: TITLE }];
    expect(readTotals(spec, { t0: "1234.5", t1: null, t2: 3 })).toEqual({ [PRICE]: 1234.5, [TOTAL]: null, [TITLE]: 3 });
  });
});

describe("renderDatabaseTable totals line", () => {
  it("appends | **Total** | … | under the rows, each total named by its function", () => {
    const md = renderDatabaseTable(
      {
        id: "db1",
        name: "Kitchen",
        properties,
        view: { ...emptyView([TITLE, PRICE, TOTAL]), hiddenPropertyIds: [NOTE] },
        rows: [{ id: "r1", title: "Sink", properties: { [PRICE]: 450, [TOTAL]: 900 } }],
        totals: { [TITLE]: { fn: "count", value: 1 }, [PRICE]: { fn: "sum", value: 450 }, [TOTAL]: { fn: "max", value: null } },
      },
      TITLE,
    );
    expect(md.split("\n")).toEqual([
      "| Name | Price | Total |",
      "| --- | --- | --- |",
      "| Sink | 450 | 900 |",
      "| **Total** (count 1) | sum 450 | max — |",
    ]);
  });
});
