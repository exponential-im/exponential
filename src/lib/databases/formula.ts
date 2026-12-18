/**
 * Formula properties (ADR-0089 §4): a number computed from number (or
 * formula) properties of the same row with `+ - * /`, unary minus and
 * parentheses — nothing else. People and agents write `prop("Price") *
 * prop("Qty")`; it is parsed once, with every `prop("…")` resolved to a
 * property id, and stored as an {@link FormulaAst}. So renaming a property
 * never breaks a formula, and {@link formulaText} renders it back with the
 * current names.
 *
 * Values are never stored: {@link evaluateFormula} computes them when a row
 * is read (client and server share this module), and the row query compiler
 * turns the same AST into SQL so formula columns sort, filter and total.
 * Hand-written recursive descent, no dependency: the grammar is five
 * operators and `prop()`, and a library would invite the function creep the
 * ADR rules out.
 */
import { findProperty, type PropertyDef } from "./schema";

export type FormulaOp = "+" | "-" | "*" | "/";

export type FormulaAst =
  | { kind: "num"; value: number }
  | { kind: "prop"; id: string }
  | { kind: "neg"; arg: FormulaAst }
  | { kind: "bin"; op: FormulaOp; left: FormulaAst; right: FormulaAst };

/** A formula that does not parse or does not resolve; `property` names the property at fault when there is one. */
export class FormulaError extends Error {
  constructor(
    message: string,
    public readonly property?: string,
  ) {
    super(message);
    this.name = "FormulaError";
  }
}

/** The types a formula may read: numbers, and other formulas. */
export function isFormulaInput(def: PropertyDef): boolean {
  return def.type === "number" || def.type === "formula";
}

type Token =
  | { t: "num"; value: number; at: number }
  | { t: "op"; value: FormulaOp; at: number }
  | { t: "("; at: number }
  | { t: ")"; at: number }
  | { t: "prop"; name: string; at: number };

const MAX_LENGTH = 2000;

function tokenize(text: string): Token[] {
  if (text.length > MAX_LENGTH) throw new FormulaError(`A formula can be at most ${MAX_LENGTH} characters`);
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
      if (!match) throw new FormulaError(`Unexpected "${ch}" at position ${i + 1}`);
      const value = Number(match[0]);
      if (!Number.isFinite(value)) throw new FormulaError(`"${match[0]}" is not a number`);
      tokens.push({ t: "num", value, at: i });
      i += match[0].length;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ t: "op", value: ch, at: i });
      i++;
      continue;
    }
    if (ch === "×") {
      tokens.push({ t: "op", value: "*", at: i });
      i++;
      continue;
    }
    if (ch === "÷") {
      tokens.push({ t: "op", value: "/", at: i });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ t: ch, at: i });
      i++;
      continue;
    }
    const call = /^prop\s*\(\s*(["'])((?:\\.|(?!\1).)*)\1\s*\)/.exec(text.slice(i));
    if (call) {
      tokens.push({ t: "prop", name: call[2]!.replace(/\\(.)/g, "$1"), at: i });
      i += call[0].length;
      continue;
    }
    const word = /^[A-Za-z_]\w*/.exec(text.slice(i));
    if (word) {
      throw new FormulaError(
        word[0] === "prop"
          ? `prop() takes a property name in quotes, e.g. prop("Price")`
          : `"${word[0]}" is not supported: a formula uses numbers, prop("Name"), + - * / and parentheses`,
      );
    }
    throw new FormulaError(`Unexpected "${ch}" at position ${i + 1}`);
  }
  return tokens;
}

/**
 * Parse `text` against `properties`. Each `prop("…")` is resolved by id or
 * (case-insensitive) name and must be a number or formula property. Throws
 * {@link FormulaError} naming what is wrong. Cycles are checked separately
 * ({@link findFormulaCycle}), since they depend on the formula's own id.
 */
export function parseFormula(text: string, properties: readonly PropertyDef[]): FormulaAst {
  const tokens = tokenize(text);
  if (tokens.length === 0) throw new FormulaError("The formula is empty");
  let pos = 0;
  const peek = () => tokens[pos];

  const primary = (): FormulaAst => {
    const token = tokens[pos];
    if (!token) throw new FormulaError("The formula ends too early");
    pos++;
    if (token.t === "num") return { kind: "num", value: token.value };
    if (token.t === "prop") {
      const def = findProperty(properties, token.name);
      if (!def) throw new FormulaError(`No property "${token.name}" on this database`, token.name);
      if (!isFormulaInput(def)) {
        throw new FormulaError(
          `"${def.name}" is a ${def.type} property; a formula reads number or formula properties only`,
          def.name,
        );
      }
      return { kind: "prop", id: def.id };
    }
    if (token.t === "op" && (token.value === "-" || token.value === "+")) {
      const arg = primary();
      return token.value === "-" ? { kind: "neg", arg } : arg;
    }
    if (token.t === "(") {
      const inner = sum();
      const close = tokens[pos];
      if (!close || close.t !== ")") throw new FormulaError(`Missing ")" for the "(" at position ${token.at + 1}`);
      pos++;
      return inner;
    }
    throw new FormulaError(`Unexpected "${token.t === "op" ? token.value : token.t}" at position ${token.at + 1}`);
  };

  const product = (): FormulaAst => {
    let left = primary();
    for (let token = peek(); token?.t === "op" && (token.value === "*" || token.value === "/"); token = peek()) {
      pos++;
      left = { kind: "bin", op: token.value, left, right: primary() };
    }
    return left;
  };

  const sum = (): FormulaAst => {
    let left = product();
    for (let token = peek(); token?.t === "op" && (token.value === "+" || token.value === "-"); token = peek()) {
      pos++;
      left = { kind: "bin", op: token.value, left, right: product() };
    }
    return left;
  };

  const ast = sum();
  const rest = tokens[pos];
  if (rest) throw new FormulaError(`Unexpected "${rest.t === "op" ? rest.value : rest.t === "prop" ? `prop("${rest.name}")` : rest.t === "num" ? rest.value : rest.t}" at position ${rest.at + 1}`);
  return ast;
}

/** Every property id the formula reads, once each. */
export function formulaReferences(ast: FormulaAst): string[] {
  const ids: string[] = [];
  const walk = (node: FormulaAst) => {
    if (node.kind === "prop") {
      if (!ids.includes(node.id)) ids.push(node.id);
    } else if (node.kind === "neg") walk(node.arg);
    else if (node.kind === "bin") {
      walk(node.left);
      walk(node.right);
    }
  };
  walk(ast);
  return ids;
}

/**
 * The name of a property on a cycle through `candidate` (a formula property,
 * with the expression it would have), or null when there is none. Depth-first
 * over formula references, with every other formula as stored.
 */
export function findFormulaCycle(
  properties: readonly PropertyDef[],
  candidate: { id: string; name: string; expression: FormulaAst },
): string | null {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const expressionOf = (id: string): FormulaAst | undefined =>
    id === candidate.id ? candidate.expression : byId.get(id)?.formula?.expression;
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): string | null => {
    if (visiting.has(id)) return id;
    if (done.has(id)) return null;
    const expression = expressionOf(id);
    if (!expression) return null;
    visiting.add(id);
    for (const ref of formulaReferences(expression)) {
      const hit = visit(ref);
      if (hit) return hit;
    }
    visiting.delete(id);
    done.add(id);
    return null;
  };
  const hit = visit(candidate.id);
  if (!hit) return null;
  return hit === candidate.id ? candidate.name : (byId.get(hit)?.name ?? hit);
}

const PRECEDENCE: Record<FormulaOp, number> = { "+": 1, "-": 1, "*": 2, "/": 2 };

/** The formula as text with the properties' current names — what the editor shows and agents read. */
export function formulaText(ast: FormulaAst, properties: readonly PropertyDef[]): string {
  const nameOf = (id: string) => properties.find((p) => p.id === id)?.name ?? id;
  const render = (node: FormulaAst, parent = 0, rightSide = false): string => {
    switch (node.kind) {
      case "num":
        return String(node.value);
      case "prop":
        return `prop("${nameOf(node.id).replace(/(["\\])/g, "\\$1")}")`;
      case "neg":
        return `-${render(node.arg, 3)}`;
      case "bin": {
        const own = PRECEDENCE[node.op];
        const text = `${render(node.left, own)} ${node.op} ${render(node.right, own, true)}`;
        // Parenthesise a lower-precedence child, and an equal one on the right of - or /.
        return own < parent || (rightSide && own === parent) ? `(${text})` : text;
      }
    }
  };
  return render(ast);
}

/** How many formulas deep one formula may read (formula → formula → …). */
export const MAX_FORMULA_HOPS = 16;

/**
 * A formula's size with every referenced formula inlined — what the row
 * query compiler emits for it. Capped at write time
 * ({@link MAX_EXPANDED_FORMULA_SIZE}), so a chain of formulas that each read
 * the previous one twice cannot grow a sort or total into a query Postgres
 * refuses.
 */
export function expandedFormulaSize(ast: FormulaAst, properties: readonly PropertyDef[]): number {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const memo = new Map<string, number>();
  const size = (node: FormulaAst, hops: number): number => {
    switch (node.kind) {
      case "num":
        return 1;
      case "prop": {
        const def = byId.get(node.id);
        if (def?.type !== "formula" || !def.formula || hops >= MAX_FORMULA_HOPS) return 1;
        const known = memo.get(def.id);
        if (known !== undefined) return known;
        const total = size(def.formula.expression, hops + 1);
        memo.set(def.id, total);
        return total;
      }
      case "neg":
        return 1 + size(node.arg, hops);
      case "bin":
        return 1 + size(node.left, hops) + size(node.right, hops);
    }
  };
  return size(ast, 0);
}

/** The largest a formula may get with its references inlined. */
export const MAX_EXPANDED_FORMULA_SIZE = 2000;

/** Round off binary floating-point noise (0.1 + 0.2), keeping ten decimals. */
function tidy(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

/**
 * The formula's value for one row: `values` are the row's stored values by
 * property id; formula references are computed in turn. Empty when any input
 * is empty, a referenced property is gone, or a division is by zero — never
 * an error, the same as the SQL the compiler emits.
 */
export function evaluateFormula(
  ast: FormulaAst,
  values: Record<string, unknown>,
  properties: readonly PropertyDef[],
): number | null {
  const byId = new Map(properties.map((p) => [p.id, p]));
  // `hops` counts steps into other formulas only — a guard against a cycle
  // that got past validation, not a limit on how long one formula may be.
  const evaluate = (node: FormulaAst, hops: number): number | null => {
    switch (node.kind) {
      case "num":
        return node.value;
      case "prop": {
        const def = byId.get(node.id);
        if (!def) return null;
        if (def.type === "formula") {
          if (hops >= MAX_FORMULA_HOPS) return null;
          return def.formula ? evaluate(def.formula.expression, hops + 1) : null;
        }
        const value = values[node.id];
        return typeof value === "number" && Number.isFinite(value) ? value : null;
      }
      case "neg": {
        const arg = evaluate(node.arg, hops);
        return arg === null ? null : -arg;
      }
      case "bin": {
        const left = evaluate(node.left, hops);
        const right = evaluate(node.right, hops);
        if (left === null || right === null) return null;
        switch (node.op) {
          case "+":
            return left + right;
          case "-":
            return left - right;
          case "*":
            return left * right;
          case "/":
            return right === 0 ? null : left / right;
        }
      }
    }
  };
  const result = evaluate(ast, 0);
  return result === null || !Number.isFinite(result) ? null : tidy(result);
}

/**
 * A row's stored values with every formula property's value added, keyed by
 * its id — what readers (the API, the projection, the public render) show.
 * Stored values under a formula's id, if any, are replaced.
 */
export function withFormulaValues<V>(
  properties: readonly PropertyDef[],
  values: Record<string, V>,
): Record<string, V | number | null> {
  const formulas = properties.filter((p) => p.type === "formula" && p.formula);
  if (formulas.length === 0) return values;
  const out: Record<string, V | number | null> = { ...values };
  for (const def of formulas) out[def.id] = evaluateFormula(def.formula!.expression, values, properties);
  return out;
}
