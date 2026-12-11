import { displayValue, optionName, type DisplayContext } from "./display";
import { escapeTableCell, type PropertyValue } from "./properties";
import type { PropertyDef } from "./schema";

/**
 * Sealed answers (ADR-0092): the pure rules of a Round — who must answer a
 * cell, when a row is complete, and what one viewer may see of a cell. No
 * Prisma, no DOM, so the server and the table block share them.
 *
 * The one rule everything here serves: **nobody sees an answer before
 * everybody sees it.** Before a cell is revealed, a viewer sees their own
 * answer and who has answered (a count when the round is anonymous), never
 * anyone else's value.
 */

/** Property types a round can seal in v1. */
export const SEALABLE_PROPERTY_TYPES = ["number", "select"] as const;

export function isSealableType(type: PropertyDef["type"]): boolean {
  return (SEALABLE_PROPERTY_TYPES as readonly string[]).includes(type);
}

/** Who answers one sealed property: every person in the round, or the person a person column names. */
export type AnsweredBy = { kind: "each" } | { kind: "person"; propertyId: string };

/** Stored form: `{ "<propertyId>": "each" | { "person": "<personPropertyId>" } }`. */
export type StoredAnsweredBy = Record<string, "each" | { person: string }>;

export function parseAnsweredBy(json: unknown, propertyIds: readonly string[]): Record<string, AnsweredBy> {
  const stored = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  const out: Record<string, AnsweredBy> = {};
  for (const id of propertyIds) {
    const entry = stored[id];
    if (entry && typeof entry === "object" && typeof (entry as { person?: unknown }).person === "string") {
      out[id] = { kind: "person", propertyId: (entry as { person: string }).person };
    } else {
      out[id] = { kind: "each" };
    }
  }
  return out;
}

export function storeAnsweredBy(answeredBy: Record<string, AnsweredBy>): StoredAnsweredBy {
  const out: StoredAnsweredBy = {};
  for (const [id, by] of Object.entries(answeredBy)) {
    out[id] = by.kind === "each" ? "each" : { person: by.propertyId };
  }
  return out;
}

export function parsePropertyIds(json: unknown): string[] {
  return Array.isArray(json) ? json.filter((id): id is string => typeof id === "string") : [];
}

/** The person a person cell names: its first user id, if any. */
export function personOf(value: PropertyValue | null | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === "string" && value ? value : null;
}

/**
 * Who must answer one sealed cell. `each`: every member. `person`: the person
 * the row's person column names, when they are a member; nobody otherwise.
 */
export function expectedAnswerers(
  answeredBy: AnsweredBy,
  rowValues: Record<string, PropertyValue | null>,
  memberIds: readonly string[],
): string[] {
  if (answeredBy.kind === "each") return [...memberIds];
  const person = personOf(rowValues[answeredBy.propertyId]);
  return person && memberIds.includes(person) ? [person] : [];
}

/** One stored answer, as the rules need it. */
export interface AnswerRecord {
  propertyId: string;
  userId: string;
  value: PropertyValue;
  firstRevealedValue?: PropertyValue | null;
}

/**
 * A row is complete when it has at least one cell someone must answer and
 * every such cell has an answer from each person due on it.
 */
export function rowIsComplete(
  propertyIds: readonly string[],
  answeredBy: Record<string, AnsweredBy>,
  rowValues: Record<string, PropertyValue | null>,
  memberIds: readonly string[],
  answers: readonly AnswerRecord[],
): boolean {
  let due = 0;
  for (const propertyId of propertyIds) {
    const by = answeredBy[propertyId] ?? { kind: "each" };
    for (const userId of expectedAnswerers(by, rowValues, memberIds)) {
      due += 1;
      if (!answers.some((a) => a.propertyId === propertyId && a.userId === userId)) return false;
    }
  }
  return due > 0;
}

/** One revealed answer as a viewer sees it. `userId` is absent in an anonymous round. */
export interface RevealedAnswer {
  userId?: string;
  value: PropertyValue;
  /** The value first revealed, when its author changed it after the reveal. */
  was?: PropertyValue;
}

/** What one viewer may see of one sealed cell. */
export interface SealedCellView {
  propertyId: string;
  revealed: boolean;
  expectedCount: number;
  answeredCount: number;
  /** Who has answered (sealed) — omitted in an anonymous round. */
  answeredBy?: string[];
  /** Who is still due (sealed) — omitted in an anonymous round. */
  waitingFor?: string[];
  /** The viewer is due on this cell. */
  isMine: boolean;
  /** The viewer's own answer, when they are due on it. */
  mine?: PropertyValue | null;
  /** Every answer, once revealed. */
  answers?: RevealedAnswer[];
}

/** Present one cell to one viewer. The only place a value leaves the answers table. */
export function presentCell(input: {
  propertyId: string;
  viewerId: string;
  anonymous: boolean;
  revealed: boolean;
  expected: readonly string[];
  answers: readonly AnswerRecord[];
}): SealedCellView {
  const { propertyId, viewerId, anonymous, revealed, expected } = input;
  const answers = input.answers.filter((a) => a.propertyId === propertyId);
  const answered = expected.filter((id) => answers.some((a) => a.userId === id));
  const isMine = expected.includes(viewerId);
  const own = answers.find((a) => a.userId === viewerId);
  const view: SealedCellView = {
    propertyId,
    revealed,
    expectedCount: expected.length,
    answeredCount: answered.length,
    isMine,
    ...(isMine || own ? { mine: own?.value ?? null } : {}),
  };
  if (!anonymous) {
    view.answeredBy = answered;
    view.waitingFor = expected.filter((id) => !answered.includes(id));
  }
  if (revealed) {
    view.answers = answers.map((a) => ({
      ...(anonymous ? {} : { userId: a.userId }),
      value: a.value,
      ...(a.firstRevealedValue !== null && a.firstRevealedValue !== undefined && a.firstRevealedValue !== a.value
        ? { was: a.firstRevealedValue }
        : {}),
    }));
  }
  return view;
}

/** A value as a number, for the average and spread: a number, or a select option whose name is one (poker cards). */
export function numericValue(def: PropertyDef, value: PropertyValue | null | undefined): number | null {
  if (typeof value === "number") return value;
  if (def.type === "select" && typeof value === "string") {
    const n = Number(optionName(def, value));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Average and spread (max − min) of the numeric answers; null when there are none. */
export function summarise(
  def: PropertyDef,
  values: readonly (PropertyValue | null | undefined)[],
): { average: number; spread: number; count: number } | null {
  const numbers = values.map((v) => numericValue(def, v)).filter((n): n is number => n !== null);
  if (numbers.length === 0) return null;
  const sum = numbers.reduce((a, b) => a + b, 0);
  return {
    average: Math.round((sum / numbers.length) * 100) / 100,
    spread: Math.max(...numbers) - Math.min(...numbers),
    count: numbers.length,
  };
}

/** "1 of 3 answered" */
export function progressText(answered: number, expected: number): string {
  return `${answered} of ${expected} answered`;
}

/**
 * A sealed cell in the page's Markdown — the same text for every reader, so
 * search and agents never see a value before the reveal. Sealed:
 * `Sealed · 1 of 2 answered`. Revealed: `James 3 · Andi 5 (avg 4)`, or the
 * values alone when the round is anonymous.
 */
export function sealedCellMarkdown(
  def: PropertyDef,
  cell: { revealed: boolean; expectedCount: number; answeredCount: number; answers?: RevealedAnswer[] },
  ctx: DisplayContext = {},
): string {
  if (!cell.revealed) return `Sealed · ${progressText(cell.answeredCount, cell.expectedCount)}`;
  const answers = cell.answers ?? [];
  if (answers.length === 0) return "No answers";
  const parts = answers.map((a) => {
    const value = displayValue(def, a.value, ctx);
    const was = a.was !== undefined ? ` (was ${displayValue(def, a.was, ctx)})` : "";
    const who = a.userId ? `${ctx.personName?.(a.userId) ?? a.userId} ` : "";
    return `${who}${value}${was}`;
  });
  const stats = answers.length > 1 ? summarise(def, answers.map((a) => a.value)) : null;
  return escapeTableCell(`${parts.join(" · ")}${stats ? ` (avg ${stats.average})` : ""}`);
}
