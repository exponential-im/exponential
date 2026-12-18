import { TRPCError } from "@trpc/server";
import type { DatabaseRoundAfterReveal, DatabaseRoundRevealScope, Prisma, PrismaClient } from "@prisma/client";

import type { PropertyValue } from "~/lib/databases/properties";
import { validateValue } from "~/lib/databases/properties";
import { rowValues } from "~/lib/databases/display";
import type { PropertyDef } from "~/lib/databases/schema";
import {
  expectedAnswerers,
  isSealableType,
  parseAnsweredBy,
  parsePropertyIds,
  presentCell,
  rowIsComplete,
  sealedCellMarkdown,
  storeAnsweredBy,
  type AnsweredBy,
  type AnswerRecord,
  type SealedCellView,
} from "~/lib/databases/rounds";
import { recordPageRevision } from "~/server/services/pages/revisions";

/**
 * Sealed answers (ADR-0092): the write and read path for Rounds. Answers live
 * in `DatabaseAnswer` and reach a Row's `properties` only at the reveal (a
 * `person` property) or never (an `each` property, which the projection and
 * the table read from here). Every value a caller sees goes through
 * `presentCell`, so nobody sees an answer before everybody does.
 *
 * Access to the holding page is the router's job; this module checks what
 * belongs to the round: membership, who is due on a cell, and who may manage.
 */

type Db = PrismaClient | Prisma.TransactionClient;

export type RevealReason = "ALL_ANSWERED" | "ALL_SUBMITTED" | "EARLY" | "DEADLINE" | "CLOSED" | "MEMBER_REMOVED";

const ROUND_SELECT = {
  id: true,
  databaseId: true,
  name: true,
  propertyIds: true,
  answeredBy: true,
  revealScope: true,
  afterReveal: true,
  anonymous: true,
  closesAt: true,
  revealedAt: true,
  revealReason: true,
  closedAt: true,
  createdById: true,
  createdAt: true,
  members: { select: { userId: true, submittedAt: true }, orderBy: { createdAt: "asc" } },
} satisfies Prisma.DatabaseRoundSelect;

type RoundRecord = Prisma.DatabaseRoundGetPayload<{ select: typeof ROUND_SELECT }>;

/** A round with its JSON columns parsed. */
export interface Round extends Omit<RoundRecord, "propertyIds" | "answeredBy"> {
  propertyIds: string[];
  answeredBy: Record<string, AnsweredBy>;
  memberIds: string[];
}

function parseRound(record: RoundRecord): Round {
  const propertyIds = parsePropertyIds(record.propertyIds);
  return {
    ...record,
    propertyIds,
    answeredBy: parseAnsweredBy(record.answeredBy, propertyIds),
    memberIds: record.members.map((m) => m.userId),
  };
}

function bad(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

function forbidden(message: string): never {
  throw new TRPCError({ code: "FORBIDDEN", message });
}

export async function loadRound(db: Db, roundId: string): Promise<Round> {
  const record = await db.databaseRound.findUnique({ where: { id: roundId }, select: ROUND_SELECT });
  if (!record) throw new TRPCError({ code: "NOT_FOUND", message: "Round not found" });
  return parseRound(record);
}

export async function loadRounds(db: Db, databaseId: string): Promise<Round[]> {
  const records = await db.databaseRound.findMany({
    where: { databaseId },
    select: ROUND_SELECT,
    orderBy: { createdAt: "asc" },
  });
  return records.map(parseRound);
}

/** The round's starter or the holding page's owner may reveal early, close, revote and change the people. */
export function canManageRound(round: Pick<Round, "createdById">, pageOwnerId: string, userId: string): boolean {
  return userId === round.createdById || userId === pageOwnerId;
}

/** Past its deadline: answers stop, everything shows. */
function pastDeadline(round: Pick<Round, "closesAt">, now: Date): boolean {
  return round.closesAt !== null && round.closesAt.getTime() <= now.getTime();
}

/** A round new rows join: not closed, not past its deadline, and (ROUND scope) not yet revealed. */
function isJoinable(round: Round, now: Date): boolean {
  if (round.closedAt || pastDeadline(round, now)) return false;
  return round.revealScope === "ROW" || round.revealedAt === null;
}

async function logEvent(
  db: Db,
  event: { roundId: string; kind: string; actorId?: string | null; rowPageId?: string | null; detail?: Prisma.InputJsonValue },
): Promise<void> {
  await db.databaseRoundEvent.create({
    data: {
      roundId: event.roundId,
      kind: event.kind,
      actorId: event.actorId ?? null,
      rowPageId: event.rowPageId ?? null,
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
    },
  });
}

// ─── Guards the ordinary write path calls ────────────────────────────────

/**
 * The properties a direct write (`updateRow`) may not touch on one row,
 * because a round holds them: an `each` property of any round the row is in
 * (its values live in the answers table, for good); a `person` property, and
 * the person column naming who answers it, while the round is not closed.
 */
export async function lockedPropertiesForRow(db: Db, rowId: string): Promise<Map<string, string>> {
  const rows = await db.databaseRoundRow.findMany({
    where: { rowPageId: rowId },
    select: { revealedAt: true, attempt: true, round: { select: ROUND_SELECT } },
  });
  const answered = await db.databaseAnswer.findMany({
    where: { rowPageId: rowId },
    select: { roundId: true, propertyId: true, attempt: true },
  });
  const locked = new Map<string, string>();
  for (const { revealedAt, attempt, round: record } of rows) {
    const round = parseRound(record);
    for (const propertyId of round.propertyIds) {
      const by = round.answeredBy[propertyId]!;
      if (by.kind === "each") {
        locked.set(propertyId, `its answers are sealed in round "${round.name}"`);
      } else if (!round.closedAt) {
        locked.set(propertyId, `it is answered through round "${round.name}"`);
        // Who answers may be set freely until someone has: then it is fixed until the reveal.
        const hasAnswer = answered.some((a) => a.roundId === round.id && a.propertyId === propertyId && a.attempt === attempt);
        if (!revealedAt && hasAnswer) locked.set(by.propertyId, `it says who answers in round "${round.name}"`);
      }
    }
  }
  return locked;
}

/** Properties an open round seals on the database: new rows (createRow, CSV) may not set them. */
export async function sealedPropertiesOfOpenRounds(db: Db, databaseId: string): Promise<Map<string, string>> {
  const rounds = await db.databaseRound.findMany({
    where: { databaseId, closedAt: null },
    select: { name: true, propertyIds: true },
  });
  const sealed = new Map<string, string>();
  for (const round of rounds) {
    for (const id of parsePropertyIds(round.propertyIds)) sealed.set(id, round.name);
  }
  return sealed;
}

/**
 * Why a property can't be removed or retyped, or null when it can: an open
 * round uses it (sealed, or as the person column saying who answers), or —
 * for a retype — any round holds `each` answers under it.
 */
export async function propertyInUseByRound(
  db: Db,
  databaseId: string,
  propertyId: string,
  change: "remove" | "retype",
): Promise<string | null> {
  const rounds = await db.databaseRound.findMany({
    where: { databaseId },
    select: { name: true, propertyIds: true, answeredBy: true, closedAt: true },
  });
  for (const round of rounds) {
    const ids = parsePropertyIds(round.propertyIds);
    const answeredBy = parseAnsweredBy(round.answeredBy, ids);
    const usesAsPerson = Object.values(answeredBy).some((by) => by.kind === "person" && by.propertyId === propertyId);
    if (!round.closedAt && (ids.includes(propertyId) || usesAsPerson)) {
      return `Round "${round.name}" is open on this property; close the round first`;
    }
    if (change === "retype" && ids.includes(propertyId) && answeredBy[propertyId]?.kind === "each") {
      return `Round "${round.name}" holds answers in this property; its type can't change`;
    }
  }
  return null;
}

/** New rows join every joinable round on their database (ADR-0092: poker rows added mid-round get points too). */
export async function joinOpenRounds(db: Db, databaseId: string, rowIds: readonly string[], now = new Date()): Promise<void> {
  if (rowIds.length === 0) return;
  const rounds = (await loadRounds(db, databaseId)).filter((r) => isJoinable(r, now));
  for (const round of rounds) {
    await db.databaseRoundRow.createMany({
      data: rowIds.map((rowPageId) => ({ roundId: round.id, rowPageId })),
      skipDuplicates: true,
    });
  }
}

// ─── Creating a round ────────────────────────────────────────────────────

export interface CreateRoundInput {
  databaseId: string;
  workspaceId: string;
  properties: readonly PropertyDef[];
  name: string;
  sealed: { propertyId: string; answeredBy: AnsweredBy }[];
  memberIds: string[];
  revealScope: DatabaseRoundRevealScope;
  afterReveal: DatabaseRoundAfterReveal;
  anonymous: boolean;
  closesAt?: Date | null;
  createdById: string;
  now?: Date;
}

/**
 * Start a round. Every existing row whose sealed cells are all empty joins
 * (a row that already has a value, or answers from an earlier round, is
 * left as it is).
 */
export async function createRound(db: Db, input: CreateRoundInput): Promise<{ id: string; rowCount: number }> {
  const now = input.now ?? new Date();
  if (input.sealed.length === 0) bad("Choose at least one property to seal");
  const seen = new Set<string>();
  for (const { propertyId, answeredBy } of input.sealed) {
    if (seen.has(propertyId)) bad("A property is listed twice");
    seen.add(propertyId);
    const def = input.properties.find((p) => p.id === propertyId);
    if (!def) bad(`No property "${propertyId}" on this database`);
    if (!isSealableType(def.type)) bad(`"${def.name}" can't be sealed: only number and select properties can`);
    if (answeredBy.kind === "person") {
      const person = input.properties.find((p) => p.id === answeredBy.propertyId);
      if (person?.type !== "person") bad(`"${def.name}" must be answered by a person property`);
    }
  }
  const memberIds = [...new Set(input.memberIds)];
  if (memberIds.length === 0) bad("Add at least one person to the round");
  const workspaceMembers = await db.workspaceUser.findMany({
    where: { workspaceId: input.workspaceId, userId: { in: memberIds } },
    select: { userId: true },
  });
  if (workspaceMembers.length !== memberIds.length) bad("Everyone in a round must be a member of the workspace");
  if (input.closesAt && input.closesAt.getTime() <= now.getTime()) bad("The deadline must be in the future");

  const sealedIds = input.sealed.map((s) => s.propertyId);
  const clash = await sealedPropertiesOfOpenRounds(db, input.databaseId);
  const taken = sealedIds.find((id) => clash.has(id));
  if (taken) bad(`Round "${clash.get(taken)}" is already open on this property`);

  const round = await db.databaseRound.create({
    data: {
      databaseId: input.databaseId,
      name: input.name,
      propertyIds: sealedIds,
      answeredBy: storeAnsweredBy(Object.fromEntries(input.sealed.map((s) => [s.propertyId, s.answeredBy]))),
      revealScope: input.revealScope,
      afterReveal: input.afterReveal,
      anonymous: input.anonymous,
      closesAt: input.closesAt ?? null,
      createdById: input.createdById,
      members: { create: memberIds.map((userId) => ({ userId })) },
    },
    select: { id: true },
  });

  const rows = await db.knowledgePage.findMany({
    where: { databaseId: input.databaseId },
    select: { id: true, properties: true },
  });
  const earlier = await db.databaseAnswer.findMany({
    where: { rowPage: { databaseId: input.databaseId }, propertyId: { in: sealedIds }, roundId: { not: round.id } },
    select: { rowPageId: true },
    distinct: ["rowPageId"],
  });
  const answeredBefore = new Set(earlier.map((a) => a.rowPageId));
  const joining = rows
    .filter((row) => {
      if (answeredBefore.has(row.id)) return false;
      const values = rowValues(row.properties);
      return sealedIds.every((id) => values[id] === null || values[id] === undefined);
    })
    .map((row) => row.id);
  await db.databaseRoundRow.createMany({ data: joining.map((rowPageId) => ({ roundId: round.id, rowPageId })) });
  await logEvent(db, { roundId: round.id, kind: "started", actorId: input.createdById, detail: { rows: joining.length } });
  return { id: round.id, rowCount: joining.length };
}

// ─── Revealing ───────────────────────────────────────────────────────────

/** What the router must re-index after a write that revealed something. */
export interface RevealEffect {
  revealedRowIds: string[];
}

async function currentAnswers(db: Db, roundId: string, rowId: string, attempt: number): Promise<AnswerRecord[]> {
  const answers = await db.databaseAnswer.findMany({
    where: { roundId, rowPageId: rowId, attempt },
    select: { propertyId: true, userId: true, value: true, firstRevealedValue: true },
  });
  return answers.map((a) => ({
    propertyId: a.propertyId,
    userId: a.userId,
    value: a.value as PropertyValue,
    firstRevealedValue: (a.firstRevealedValue as PropertyValue | null) ?? null,
  }));
}

/**
 * Copy a row's `person`-property answers into its `properties`, under the
 * row lock, as one revision. `each` answers stay where they are.
 */
async function writePersonAnswers(
  db: Db,
  round: Round,
  rowId: string,
  attempt: number,
  actorId: string | null,
): Promise<void> {
  const personProps = round.propertyIds.filter((id) => round.answeredBy[id]?.kind === "person");
  if (personProps.length === 0) return;
  const [locked] = await db.$queryRaw<{ properties: Prisma.JsonValue }[]>`
    SELECT "properties" FROM "KnowledgePage" WHERE "id" = ${rowId} FOR UPDATE
  `;
  if (!locked) return;
  const values = { ...rowValues(locked.properties) };
  const answers = await currentAnswers(db, round.id, rowId, attempt);
  let changed = false;
  for (const propertyId of personProps) {
    const by = round.answeredBy[propertyId]!;
    const due = expectedAnswerers(by, values, round.memberIds)[0];
    const answer = answers.find((a) => a.propertyId === propertyId && a.userId === due);
    const next = answer?.value ?? null;
    if ((values[propertyId] ?? null) === next) continue;
    if (next === null) delete values[propertyId];
    else values[propertyId] = next;
    changed = true;
  }
  if (!changed) return;
  await db.knowledgePage.update({ where: { id: rowId }, data: { properties: values } });
  await recordPageRevision(db, {
    pageId: rowId,
    kind: "properties",
    authorId: actorId ?? round.createdById,
    note: `Sealed answers revealed (${round.name})`,
  });
}

/** Reveal some rows of a round in one go. Rows already revealed are skipped. */
async function revealRows(
  db: Db,
  round: Round,
  rowIds: readonly string[] | "all",
  reason: RevealReason,
  actorId: string | null,
  now: Date,
): Promise<string[]> {
  const rows = await db.databaseRoundRow.findMany({
    where: { roundId: round.id, revealedAt: null, ...(rowIds === "all" ? {} : { rowPageId: { in: [...rowIds] } }) },
    select: { id: true, rowPageId: true, attempt: true },
  });
  for (const row of rows) {
    await db.databaseRoundRow.update({ where: { id: row.id }, data: { revealedAt: now, revealReason: reason } });
    await writePersonAnswers(db, round, row.rowPageId, row.attempt, actorId);
  }
  if (rows.length > 0 && round.revealScope === "ROW") {
    for (const row of rows) {
      await logEvent(db, { roundId: round.id, kind: "revealed", actorId, rowPageId: row.rowPageId, detail: { reason } });
    }
  }
  return rows.map((r) => r.rowPageId);
}

/** Reveal everything in the round (ROUND scope's reveal, a deadline, a close). */
async function revealRound(db: Db, round: Round, reason: RevealReason, actorId: string | null, now: Date): Promise<string[]> {
  const revealed = await revealRows(db, round, "all", reason, actorId, now);
  if (round.revealScope === "ROUND" && !round.revealedAt) {
    await db.databaseRound.update({ where: { id: round.id }, data: { revealedAt: now, revealReason: reason } });
    await logEvent(db, { roundId: round.id, kind: "revealed", actorId, detail: { reason } });
  }
  return revealed;
}

/** Reveal a ROW-scope row once everyone due on it has answered. */
async function revealRowIfComplete(db: Db, round: Round, rowId: string, actorId: string, now: Date): Promise<string[]> {
  if (round.revealScope !== "ROW") return [];
  const row = await db.databaseRoundRow.findUnique({
    where: { roundId_rowPageId: { roundId: round.id, rowPageId: rowId } },
    select: { attempt: true, revealedAt: true, rowPage: { select: { properties: true } } },
  });
  if (!row || row.revealedAt) return [];
  const answers = await currentAnswers(db, round.id, rowId, row.attempt);
  const complete = rowIsComplete(round.propertyIds, round.answeredBy, rowValues(row.rowPage.properties), round.memberIds, answers);
  return complete ? revealRows(db, round, [rowId], "ALL_ANSWERED", actorId, now) : [];
}

/** Lazily apply a deadline: the first read or write after `closesAt` reveals the round. */
export async function settleDeadline(db: PrismaClient, round: Round, now = new Date()): Promise<string[]> {
  if (round.closedAt || !pastDeadline(round, now)) return [];
  if (round.revealScope === "ROUND" && round.revealedAt) return [];
  if (round.revealScope === "ROW") {
    const sealed = await db.databaseRoundRow.count({ where: { roundId: round.id, revealedAt: null } });
    if (sealed === 0) return [];
  }
  return db.$transaction(async (tx) => {
    const [fresh] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "DatabaseRound" WHERE "id" = ${round.id} FOR UPDATE
    `;
    if (!fresh) return [];
    return revealRound(tx, await loadRound(tx, round.id), "DEADLINE", null, now);
  });
}

// ─── Answering ───────────────────────────────────────────────────────────

/**
 * Answer one sealed cell as `userId`. `null` clears an answer not yet
 * revealed. After the reveal, an answer changes only in a CHANGE round; the
 * first revealed value is kept. A ROW-scope row reveals when it completes.
 */
export async function answerCell(
  db: PrismaClient,
  input: {
    round: Round;
    rowId: string;
    propertyId: string;
    userId: string;
    value: unknown;
    properties: readonly PropertyDef[];
    now?: Date;
  },
): Promise<RevealEffect> {
  const { round, rowId, propertyId, userId } = input;
  const now = input.now ?? new Date();
  if (round.closedAt) bad("This round is closed");
  if (!round.memberIds.includes(userId)) forbidden("You are not in this round");
  if (!round.propertyIds.includes(propertyId)) bad("This property is not sealed in this round");
  const def = input.properties.find((p) => p.id === propertyId);
  if (!def) bad(`No property "${propertyId}" on this database`);
  const checked = validateValue(def, input.value);
  if (!checked.ok) bad(`"${def.name}": ${checked.reason}`);
  const value = checked.value;

  const revealedRowIds = await db.$transaction(async (tx) => {
    // One answer at a time per row, so the last answer in always sees the others.
    const [row] = await tx.$queryRaw<{ id: string; attempt: number; revealedAt: Date | null }[]>`
      SELECT "id", "attempt", "revealedAt" FROM "DatabaseRoundRow"
      WHERE "roundId" = ${round.id} AND "rowPageId" = ${rowId} FOR UPDATE
    `;
    if (!row) bad("This row is not in the round");
    const page = await tx.knowledgePage.findUnique({ where: { id: rowId }, select: { properties: true } });
    const expected = expectedAnswerers(round.answeredBy[propertyId]!, rowValues(page?.properties), round.memberIds);
    if (!expected.includes(userId)) forbidden("This cell is not yours to answer");
    const where = {
      roundId_rowPageId_propertyId_userId_attempt: { roundId: round.id, rowPageId: rowId, propertyId, userId, attempt: row.attempt },
    };
    const existing = await tx.databaseAnswer.findUnique({ where, select: { value: true, firstRevealedValue: true } });
    const revealed = row.revealedAt !== null || (round.revealScope === "ROUND" && round.revealedAt !== null);

    if (revealed) {
      if (round.afterReveal !== "CHANGE") bad("Answers are locked after the reveal");
      if (value === null) bad("A revealed answer can be changed but not cleared");
      if (existing) {
        await tx.databaseAnswer.update({
          where,
          data: {
            value,
            changedAfterRevealAt: now,
            ...(existing.firstRevealedValue === null ? { firstRevealedValue: existing.value as Prisma.InputJsonValue } : {}),
          },
        });
      } else {
        await tx.databaseAnswer.create({
          data: { roundId: round.id, rowPageId: rowId, propertyId, userId, attempt: row.attempt, value, changedAfterRevealAt: now },
        });
      }
      await writePersonAnswers(tx, round, rowId, row.attempt, userId);
      await logEvent(tx, { roundId: round.id, kind: "changed", actorId: userId, rowPageId: rowId, detail: { propertyId } });
      return [rowId];
    }

    if (value === null) {
      if (existing) await tx.databaseAnswer.delete({ where });
      await logEvent(tx, { roundId: round.id, kind: "cleared", actorId: userId, rowPageId: rowId, detail: { propertyId } });
      return [];
    }
    await tx.databaseAnswer.upsert({
      where,
      create: { roundId: round.id, rowPageId: rowId, propertyId, userId, attempt: row.attempt, value },
      update: { value },
    });
    if (!existing) {
      await logEvent(tx, { roundId: round.id, kind: "answered", actorId: userId, rowPageId: rowId, detail: { propertyId } });
    }
    return revealRowIfComplete(tx, round, rowId, userId, now);
  });
  return { revealedRowIds };
}

/** Submit: done answering (ROUND scope). When everyone has, the round reveals. */
export async function submitRound(db: PrismaClient, round: Round, userId: string, now = new Date()): Promise<RevealEffect> {
  if (round.closedAt) bad("This round is closed");
  if (round.revealScope !== "ROUND") bad("Only a round revealed all at once has Submit");
  if (!round.memberIds.includes(userId)) forbidden("You are not in this round");
  if (round.revealedAt) return { revealedRowIds: [] };
  const revealedRowIds = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "DatabaseRound" WHERE "id" = ${round.id} FOR UPDATE`;
    await tx.databaseRoundMember.update({
      where: { roundId_userId: { roundId: round.id, userId } },
      data: { submittedAt: now },
    });
    await logEvent(tx, { roundId: round.id, kind: "submitted", actorId: userId });
    const pending = await tx.databaseRoundMember.count({ where: { roundId: round.id, submittedAt: null } });
    return pending === 0 ? revealRound(tx, round, "ALL_SUBMITTED", userId, now) : [];
  });
  return { revealedRowIds };
}

// ─── Managing ────────────────────────────────────────────────────────────

/** Reveal early: one row (ROW scope) or everything. */
export async function revealEarly(db: PrismaClient, round: Round, actorId: string, rowId?: string, now = new Date()): Promise<RevealEffect> {
  if (round.closedAt) bad("This round is closed");
  const revealedRowIds = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "DatabaseRound" WHERE "id" = ${round.id} FOR UPDATE`;
    if (rowId && round.revealScope === "ROW") return revealRows(tx, round, [rowId], "EARLY", actorId, now);
    return revealRound(tx, round, "EARLY", actorId, now);
  });
  return { revealedRowIds };
}

/** Vote again on a revealed row (ROW scope): a new attempt, everyone answers afresh; the old answers are kept. */
export async function revoteRow(db: PrismaClient, round: Round, actorId: string, rowId: string): Promise<RevealEffect> {
  if (round.closedAt) bad("This round is closed");
  if (round.revealScope !== "ROW") bad("Vote again works row by row; this round reveals all at once");
  await db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; attempt: number; revealedAt: Date | null }[]>`
      SELECT "id", "attempt", "revealedAt" FROM "DatabaseRoundRow"
      WHERE "roundId" = ${round.id} AND "rowPageId" = ${rowId} FOR UPDATE
    `;
    if (!row) bad("This row is not in the round");
    if (!row.revealedAt) bad("This row has not been revealed yet");
    await tx.databaseRoundRow.update({
      where: { id: row.id },
      data: { attempt: row.attempt + 1, revealedAt: null, revealReason: null },
    });
    // A `person` answer was copied into the row at the reveal: seal it again.
    await writePersonAnswers(tx, round, rowId, row.attempt + 1, actorId);
    await logEvent(tx, { roundId: round.id, kind: "revote", actorId, rowPageId: rowId, detail: { attempt: row.attempt + 1 } });
  });
  return { revealedRowIds: [rowId] };
}

/** Close: reveal what is in, then stop taking answers. */
export async function closeRound(db: PrismaClient, round: Round, actorId: string, now = new Date()): Promise<RevealEffect> {
  if (round.closedAt) return { revealedRowIds: [] };
  const revealedRowIds = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "DatabaseRound" WHERE "id" = ${round.id} FOR UPDATE`;
    const revealed = await revealRound(tx, round, "CLOSED", actorId, now);
    await tx.databaseRound.update({ where: { id: round.id }, data: { closedAt: now } });
    await logEvent(tx, { roundId: round.id, kind: "closed", actorId });
    return revealed;
  });
  return { revealedRowIds };
}

/**
 * Change who is in the round. A person removed loses their unrevealed
 * answers, unseen; rows (or the round) that were only waiting on them reveal.
 */
export async function setRoundMembers(
  db: PrismaClient,
  round: Round,
  input: { workspaceId: string; memberIds: string[]; actorId: string; now?: Date },
): Promise<RevealEffect> {
  const now = input.now ?? new Date();
  if (round.closedAt) bad("This round is closed");
  const next = [...new Set(input.memberIds)];
  if (next.length === 0) bad("A round needs at least one person");
  const inWorkspace = await db.workspaceUser.count({ where: { workspaceId: input.workspaceId, userId: { in: next } } });
  if (inWorkspace !== next.length) bad("Everyone in a round must be a member of the workspace");
  const added = next.filter((id) => !round.memberIds.includes(id));
  const removed = round.memberIds.filter((id) => !next.includes(id));
  if (added.length === 0 && removed.length === 0) return { revealedRowIds: [] };

  const revealedRowIds = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "DatabaseRound" WHERE "id" = ${round.id} FOR UPDATE`;
    if (removed.length > 0) {
      const unrevealed = await tx.databaseRoundRow.findMany({
        where: { roundId: round.id, revealedAt: null },
        select: { rowPageId: true },
      });
      const sealedRows = round.revealScope === "ROUND" && round.revealedAt ? [] : unrevealed.map((r) => r.rowPageId);
      await tx.databaseAnswer.deleteMany({
        where: { roundId: round.id, userId: { in: removed }, rowPageId: { in: sealedRows } },
      });
      await tx.databaseRoundMember.deleteMany({ where: { roundId: round.id, userId: { in: removed } } });
    }
    if (added.length > 0) {
      await tx.databaseRoundMember.createMany({
        data: added.map((userId) => ({ roundId: round.id, userId })),
        skipDuplicates: true,
      });
    }
    await logEvent(tx, { roundId: round.id, kind: "members", actorId: input.actorId, detail: { added, removed } });

    const updated = await loadRound(tx, round.id);
    if (updated.revealScope === "ROUND") {
      if (updated.revealedAt) return [];
      const pending = updated.members.filter((m) => m.submittedAt === null).length;
      return pending === 0 ? revealRound(tx, updated, "MEMBER_REMOVED", input.actorId, now) : [];
    }
    if (removed.length === 0) return [];
    const unrevealed = await tx.databaseRoundRow.findMany({
      where: { roundId: round.id, revealedAt: null },
      select: { rowPageId: true },
    });
    const revealed: string[] = [];
    for (const { rowPageId } of unrevealed) {
      revealed.push(...(await revealRowIfComplete(tx, updated, rowPageId, input.actorId, now)));
    }
    return revealed;
  });
  return { revealedRowIds };
}

// ─── Reading ─────────────────────────────────────────────────────────────

/** One round as one viewer sees it. */
export interface RoundView {
  id: string;
  name: string;
  propertyIds: string[];
  answeredBy: Record<string, AnsweredBy>;
  revealScope: DatabaseRoundRevealScope;
  afterReveal: DatabaseRoundAfterReveal;
  anonymous: boolean;
  closesAt: Date | null;
  revealedAt: Date | null;
  revealReason: string | null;
  closedAt: Date | null;
  createdById: string;
  createdAt: Date;
  canManage: boolean;
  isMember: boolean;
  /** People in the round; `submitted` is omitted in an anonymous round, except the viewer's own. */
  members: { userId: string; submitted?: boolean }[];
  submittedCount: number;
  /** Per row in the round: its attempt, whether it is revealed, and each sealed cell as the viewer may see it. */
  rows: Record<string, { attempt: number; revealed: boolean; revealReason: string | null; cells: Record<string, SealedCellView> }>;
  /** The round log, newest first. In an anonymous round, answers carry no name. */
  events: { kind: string; actorId: string | null; rowPageId: string | null; createdAt: Date; detail: Prisma.JsonValue }[];
}

/** Every round on a database, as `viewerId` may see it. Applies due deadlines first. */
export async function viewRounds(
  db: PrismaClient,
  input: { databaseId: string; viewerId: string; pageOwnerId: string; now?: Date },
): Promise<RoundView[]> {
  const now = input.now ?? new Date();
  let rounds = await loadRounds(db, input.databaseId);
  let settled = false;
  for (const round of rounds) {
    if ((await settleDeadline(db, round, now)).length > 0) settled = true;
  }
  if (settled) rounds = await loadRounds(db, input.databaseId);
  if (rounds.length === 0) return [];

  const roundIds = rounds.map((r) => r.id);
  const [roundRows, answers, events] = await Promise.all([
    db.databaseRoundRow.findMany({
      where: { roundId: { in: roundIds } },
      select: { roundId: true, rowPageId: true, attempt: true, revealedAt: true, revealReason: true, rowPage: { select: { properties: true } } },
    }),
    db.databaseAnswer.findMany({
      where: { roundId: { in: roundIds } },
      select: { roundId: true, rowPageId: true, propertyId: true, userId: true, attempt: true, value: true, firstRevealedValue: true },
    }),
    db.databaseRoundEvent.findMany({
      where: { roundId: { in: roundIds } },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { roundId: true, kind: true, actorId: true, rowPageId: true, createdAt: true, detail: true },
    }),
  ]);

  return rounds.map((round) => {
    const isMember = round.memberIds.includes(input.viewerId);
    const rows: RoundView["rows"] = {};
    for (const row of roundRows.filter((r) => r.roundId === round.id)) {
      const revealed = row.revealedAt !== null;
      const rowAnswers: AnswerRecord[] = answers
        .filter((a) => a.roundId === round.id && a.rowPageId === row.rowPageId && a.attempt === row.attempt)
        .map((a) => ({
          propertyId: a.propertyId,
          userId: a.userId,
          value: a.value as PropertyValue,
          firstRevealedValue: (a.firstRevealedValue as PropertyValue | null) ?? null,
        }));
      const values = rowValues(row.rowPage.properties);
      const cells: Record<string, SealedCellView> = {};
      for (const propertyId of round.propertyIds) {
        cells[propertyId] = presentCell({
          propertyId,
          viewerId: input.viewerId,
          anonymous: round.anonymous,
          revealed,
          expected: expectedAnswerers(round.answeredBy[propertyId]!, values, round.memberIds),
          answers: rowAnswers,
        });
      }
      rows[row.rowPageId] = { attempt: row.attempt, revealed, revealReason: row.revealReason, cells };
    }
    return {
      id: round.id,
      name: round.name,
      propertyIds: round.propertyIds,
      answeredBy: round.answeredBy,
      revealScope: round.revealScope,
      afterReveal: round.afterReveal,
      anonymous: round.anonymous,
      closesAt: round.closesAt,
      revealedAt: round.revealedAt,
      revealReason: round.revealReason,
      closedAt: round.closedAt,
      createdById: round.createdById,
      createdAt: round.createdAt,
      canManage: canManageRound(round, input.pageOwnerId, input.viewerId),
      isMember,
      members: round.members.map((m) => ({
        userId: m.userId,
        ...(!round.anonymous || m.userId === input.viewerId ? { submitted: m.submittedAt !== null } : {}),
      })),
      submittedCount: round.members.filter((m) => m.submittedAt !== null).length,
      rows,
      events: events
        .filter((e) => e.roundId === round.id)
        .map((e) => ({
          kind: e.kind,
          actorId: round.anonymous && ["answered", "cleared", "changed", "submitted"].includes(e.kind) ? null : e.actorId,
          rowPageId: e.rowPageId,
          createdAt: e.createdAt,
          detail: e.detail,
        })),
    };
  });
}

/**
 * The projection's text for sealed cells (ADR-0092 §2): by row id, by
 * property id, the Markdown to show instead of the stored value. A sealed
 * cell reads `Sealed · n of m answered`; a revealed `each` cell lists the
 * answers. A revealed `person` cell is already in `properties`, so it has no
 * entry. The latest round on a cell wins. The same for every reader.
 */
export async function sealedCellOverrides(
  db: Db,
  databaseId: string,
  properties: readonly PropertyDef[],
  rowIds: readonly string[],
): Promise<Map<string, Record<string, string>>> {
  const out = new Map<string, Record<string, string>>();
  if (rowIds.length === 0) return out;
  const roundRows = await db.databaseRoundRow.findMany({
    where: { rowPageId: { in: [...rowIds] }, round: { databaseId } },
    select: {
      rowPageId: true,
      attempt: true,
      revealedAt: true,
      rowPage: { select: { properties: true } },
      round: { select: ROUND_SELECT },
    },
    orderBy: { round: { createdAt: "asc" } },
  });
  if (roundRows.length === 0) return out;
  const answers = await db.databaseAnswer.findMany({
    where: { rowPageId: { in: roundRows.map((r) => r.rowPageId) }, round: { databaseId } },
    select: { roundId: true, rowPageId: true, propertyId: true, userId: true, attempt: true, value: true, firstRevealedValue: true },
  });
  const users = await db.user.findMany({
    where: { id: { in: [...new Set(answers.map((a) => a.userId))] } },
    select: { id: true, name: true, email: true },
  });
  const names = new Map(users.map((u) => [u.id, u.name ?? u.email ?? u.id]));
  for (const roundRow of roundRows) {
    const round = parseRound(roundRow.round);
    const values = rowValues(roundRow.rowPage.properties);
    const revealed = roundRow.revealedAt !== null;
    const rowAnswers: AnswerRecord[] = answers
      .filter((a) => a.roundId === round.id && a.rowPageId === roundRow.rowPageId && a.attempt === roundRow.attempt)
      .map((a) => ({
        propertyId: a.propertyId,
        userId: a.userId,
        value: a.value as PropertyValue,
        firstRevealedValue: (a.firstRevealedValue as PropertyValue | null) ?? null,
      }));
    const cells = out.get(roundRow.rowPageId) ?? {};
    for (const propertyId of round.propertyIds) {
      const def = properties.find((p) => p.id === propertyId);
      if (!def) continue;
      const by = round.answeredBy[propertyId]!;
      if (revealed && by.kind === "person") {
        delete cells[propertyId];
        continue;
      }
      const cell = presentCell({
        propertyId,
        viewerId: "",
        anonymous: round.anonymous,
        revealed,
        expected: expectedAnswerers(by, values, round.memberIds),
        answers: rowAnswers,
      });
      cells[propertyId] = sealedCellMarkdown(def, cell, { personName: (id) => names.get(id) });
    }
    out.set(roundRow.rowPageId, cells);
  }
  return out;
}
