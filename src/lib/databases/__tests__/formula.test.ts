/**
 * Formula properties (ADR-0089 §4): same-row arithmetic over number and
 * formula properties, parsed to ids, evaluated when read, rendered back with
 * the current names.
 */
import { describe, expect, it } from "vitest";

import {
  evaluateFormula,
  expandedFormulaSize,
  findFormulaCycle,
  FormulaError,
  formulaReferences,
  formulaText,
  parseFormula,
  withFormulaValues,
  type FormulaAst,
} from "../formula";
import type { PropertyDef } from "../schema";

const PRICE = "pprice000001";
const QTY = "pqty00000001";
const NAME = "pname0000001";
const TOTAL = "ptotal000001";
const properties: PropertyDef[] = [
  { id: NAME, name: "Name", type: "title" },
  { id: PRICE, name: "Price", type: "number" },
  { id: QTY, name: "Qty", type: "number" },
];

describe("parseFormula", () => {
  it("resolves prop() by name (any case) or id to ids, with * and / binding tighter than + and -", () => {
    const ast = parseFormula('prop("price") * prop("Qty") + 2 / 4', properties);
    expect(ast).toEqual({
      kind: "bin",
      op: "+",
      left: { kind: "bin", op: "*", left: { kind: "prop", id: PRICE }, right: { kind: "prop", id: QTY } },
      right: { kind: "bin", op: "/", left: { kind: "num", value: 2 }, right: { kind: "num", value: 4 } },
    });
    expect(parseFormula(`prop('${PRICE}')`, properties)).toEqual({ kind: "prop", id: PRICE });
  });

  it("takes parentheses, unary minus, decimals and × ÷", () => {
    expect(parseFormula("-(1.5 + .5) × 2 ÷ 4", properties)).toEqual({
      kind: "bin",
      op: "/",
      left: {
        kind: "bin",
        op: "*",
        left: { kind: "neg", arg: { kind: "bin", op: "+", left: { kind: "num", value: 1.5 }, right: { kind: "num", value: 0.5 } } },
        right: { kind: "num", value: 2 },
      },
      right: { kind: "num", value: 4 },
    });
  });

  it("refuses an unknown property, a non-number property and anything outside the grammar, naming what is wrong", () => {
    const failure = (text: string) => {
      try {
        parseFormula(text, properties);
      } catch (error) {
        return error as FormulaError;
      }
      throw new Error("expected a FormulaError");
    };
    expect(failure('prop("Cost")')).toMatchObject({ message: 'No property "Cost" on this database', property: "Cost" });
    expect(failure('prop("Name") * 2').message).toBe('"Name" is a title property; a formula reads number or formula properties only');
    expect(failure("round(2)").message).toContain('"round" is not supported');
    expect(failure("(1 + 2").message).toContain('Missing ")"');
    expect(failure("1 +").message).toBe("The formula ends too early");
    expect(failure("1 2").message).toContain('Unexpected "2"');
    expect(failure("").message).toBe("The formula is empty");
    expect(failure("prop(Price)").message).toContain("in quotes");
  });
});

describe("formulaText", () => {
  it("renders with the current names, adding only the parentheses precedence needs", () => {
    const ast = parseFormula('(prop("Price") - 1) * prop("Qty") - (2 - 1)', properties);
    const renamed = properties.map((p) => (p.id === PRICE ? { ...p, name: "Unit price" } : p));
    expect(formulaText(ast, renamed)).toBe('(prop("Unit price") - 1) * prop("Qty") - (2 - 1)');
    expect(formulaText(parseFormula("1 - 2 - 3", properties), properties)).toBe("1 - 2 - 3");
    expect(formulaText(parseFormula("-prop(\"Qty\")", properties), properties)).toBe('-prop("Qty")');
  });

  it("round-trips: parsing the rendered text gives the same formula", () => {
    const ast = parseFormula('prop("Price") / (prop("Qty") + 1) * -2', properties);
    expect(parseFormula(formulaText(ast, properties), properties)).toEqual(ast);
  });
});

describe("evaluateFormula", () => {
  const total: PropertyDef = {
    id: TOTAL,
    name: "Total",
    type: "formula",
    formula: { expression: parseFormula('prop("Price") * prop("Qty")', properties) },
  };
  const all = [...properties, total];

  it("computes from the row's numbers, through other formulas, without float noise", () => {
    expect(evaluateFormula(total.formula!.expression, { [PRICE]: 2.5, [QTY]: 4 }, all)).toBe(10);
    const withTax = parseFormula('prop("Total") * 1.1', all);
    expect(evaluateFormula(withTax, { [PRICE]: 0.1, [QTY]: 3 }, all)).toBe(0.33);
    expect(evaluateFormula(parseFormula("0.1 + 0.2", all), {}, all)).toBe(0.3);
  });

  it("is empty — never an error — for an empty input, a division by zero or a property that is gone", () => {
    expect(evaluateFormula(total.formula!.expression, { [PRICE]: 2 }, all)).toBeNull();
    expect(evaluateFormula(parseFormula('prop("Price") / prop("Qty")', all), { [PRICE]: 2, [QTY]: 0 }, all)).toBeNull();
    const orphan: FormulaAst = { kind: "prop", id: "gone" };
    expect(evaluateFormula(orphan, {}, all)).toBeNull();
    // A stale text value in a number column reads as empty, as the SQL does.
    expect(evaluateFormula(total.formula!.expression, { [PRICE]: "2", [QTY]: 3 }, all)).toBeNull();
  });

  it("withFormulaValues adds every formula's value to the row's values", () => {
    expect(withFormulaValues(all, { [PRICE]: 3, [QTY]: 2 })).toEqual({ [PRICE]: 3, [QTY]: 2, [TOTAL]: 6 });
    expect(withFormulaValues(properties, { [PRICE]: 3 })).toEqual({ [PRICE]: 3 });
  });
});

describe("findFormulaCycle and formulaReferences", () => {
  it("finds a cycle through the candidate, naming a property on it; none for a chain", () => {
    const a: PropertyDef = { id: "fa", name: "A", type: "formula", formula: { expression: { kind: "prop", id: "fb" } } };
    const b: PropertyDef = { id: "fb", name: "B", type: "formula", formula: { expression: { kind: "prop", id: PRICE } } };
    const defs = [...properties, a, b];
    // B pointing back at A closes the loop.
    expect(findFormulaCycle(defs, { id: "fb", name: "B", expression: { kind: "prop", id: "fa" } })).toBe("B");
    expect(findFormulaCycle(defs, { id: "fb", name: "B", expression: { kind: "prop", id: QTY } })).toBeNull();
    expect(findFormulaCycle(defs, { id: "fa", name: "A", expression: { kind: "prop", id: "fa" } })).toBe("A");
    expect(formulaReferences(parseFormula('prop("Price") * prop("Price") + prop("Qty")', properties))).toEqual([PRICE, QTY]);
  });
});

describe("long formulas and expansion", () => {
  it("a long formula still computes: the guard counts hops into other formulas, not nodes", () => {
    const text = Array.from({ length: 40 }, () => "1").join(" + ");
    expect(evaluateFormula(parseFormula(text, properties), {}, properties)).toBe(40);
    const deep = Array.from({ length: 40 }, () => 'prop("Price")').join(" + ");
    expect(evaluateFormula(parseFormula(deep, properties), { [PRICE]: 2 }, properties)).toBe(80);
  });

  it("expandedFormulaSize counts inlined references, so a doubling chain grows fast", () => {
    const chain: PropertyDef[] = [...properties];
    let previous = PRICE;
    for (let i = 0; i < 12; i++) {
      const id = `f${i}`;
      chain.push({
        id,
        name: `F${i}`,
        type: "formula",
        formula: { expression: { kind: "bin", op: "+", left: { kind: "prop", id: previous }, right: { kind: "prop", id: previous } } },
      });
      previous = id;
    }
    expect(expandedFormulaSize({ kind: "prop", id: "f0" }, chain)).toBe(3);
    expect(expandedFormulaSize({ kind: "prop", id: "f11" }, chain)).toBe(2 ** 13 - 1);
  });
});
