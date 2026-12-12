import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "@prisma/client";

import { protectedProcedure } from "~/server/api/trpc";
import { TEXT_LIMITS, boundedText } from "~/lib/text-limits";
import { parseProperties } from "~/lib/databases/schema";
import { ensurePageAccess, PAGE_ACCESS_SELECT } from "~/server/services/pages/access";
import { getEmbeddingTriggerService } from "~/server/services/embedding/EmbeddingTriggerService";
import {
  answerCell,
  canManageRound,
  closeRound,
  createRound,
  loadRound,
  revealEarly,
  revoteRow,
  setRoundMembers,
  settleDeadline,
  submitRound,
  viewRounds,
  type RevealEffect,
  type Round,
} from "~/server/services/databases/rounds";

/**
 * Sealed answers (ADR-0092): the `database.*` procedures for Rounds. Spread
 * into `databaseRouter`. Access resolves through the holding page, as for
 * every database procedure: **edit** to start a round, **view** to answer,
 * submit and read — an answer is not an edit to the page. Revealing early,
 * closing, Vote again and changing the people are for the round's starter
 * or the page's owner. There is no admin escape hatch.
 */

const HOLDING_SELECT = {
  id: true,
  workspaceId: true,
  pageId: true,
  properties: true,
  page: { select: PAGE_ACCESS_SELECT },
} as const;

async function loadHolding(db: PrismaClient, databaseId: string) {
  const database = await db.pageDatabase.findUnique({ where: { id: databaseId }, select: HOLDING_SELECT });
  if (!database) throw new TRPCError({ code: "NOT_FOUND", message: "Database not found" });
  return database;
}

/** A round, its database and holding page, with view access checked and a due deadline applied. */
async function loadRoundForCaller(db: PrismaClient, userId: string, roundId: string) {
  let round = await loadRound(db, roundId);
  const database = await loadHolding(db, round.databaseId);
  await ensurePageAccess(db, userId, database.page, "view");
  if ((await settleDeadline(db, round)).length > 0) {
    reindexRows(db, database.pageId, []);
    round = await loadRound(db, roundId);
  }
  return { round, database };
}

function assertCanManage(round: Round, pageOwnerId: string, userId: string): void {
  if (!canManageRound(round, pageOwnerId, userId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only the person who started the round, or the page's owner, can do this",
    });
  }
}

/** A reveal changes the holding page's table and each revealed row's header: re-index them. */
function reindexRows(db: PrismaClient, holdingPageId: string, rowIds: readonly string[]): void {
  const embeddings = getEmbeddingTriggerService(db);
  embeddings.triggerPageEmbedding(holdingPageId);
  for (const id of rowIds) embeddings.triggerPageEmbedding(id);
}

function afterReveal(db: PrismaClient, holdingPageId: string, effect: RevealEffect): RevealEffect {
  if (effect.revealedRowIds.length > 0) reindexRows(db, holdingPageId, effect.revealedRowIds);
  return effect;
}

const answeredByInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("each") }),
  z.object({ kind: z.literal("person"), propertyId: z.string().min(1) }),
]);

export const roundProcedures = {
  /**
   * Start a round on a database: seal some number or select properties, name
   * the people, and say how the answers reveal. Edit access on the holding page.
   */
  createRound: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: boundedText("Name", TEXT_LIMITS.LABEL, { min: 1 }),
        sealed: z.array(z.object({ propertyId: z.string().min(1), answeredBy: answeredByInput })).min(1).max(20),
        memberIds: z.array(z.string().min(1)).min(1).max(100),
        revealScope: z.enum(["ROW", "ROUND"]),
        afterReveal: z.enum(["LOCK", "CHANGE"]).default("LOCK"),
        anonymous: z.boolean().default(false),
        closesAt: z.coerce.date().nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const database = await loadHolding(ctx.db, input.id);
      await ensurePageAccess(ctx.db, userId, database.page, "edit");
      const created = await ctx.db.$transaction((tx) =>
        createRound(tx, {
          databaseId: database.id,
          workspaceId: database.workspaceId,
          properties: parseProperties(database.properties),
          name: input.name.trim(),
          sealed: input.sealed,
          memberIds: input.memberIds,
          revealScope: input.revealScope,
          afterReveal: input.afterReveal,
          anonymous: input.anonymous,
          closesAt: input.closesAt ?? null,
          createdById: userId,
        }),
      );
      reindexRows(ctx.db, database.pageId, []);
      return created;
    }),

  /**
   * Every round on a database, as the caller may see it: the people and who
   * has answered, the caller's own answers, and revealed values. Never
   * another person's answer before the reveal. View access.
   */
  getRounds: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const database = await loadHolding(ctx.db, input.id);
      await ensurePageAccess(ctx.db, userId, database.page, "view");
      const rounds = await viewRounds(ctx.db, {
        databaseId: database.id,
        viewerId: userId,
        pageOwnerId: database.page.createdById,
      });
      return { viewerId: userId, rounds };
    }),

  /** Answer one sealed cell as yourself; `null` clears an answer not yet revealed. View access. */
  answer: protectedProcedure
    .input(
      z.object({
        roundId: z.string(),
        rowId: z.string(),
        propertyId: z.string(),
        value: z.unknown(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { round, database } = await loadRoundForCaller(ctx.db, userId, input.roundId);
      const effect = await answerCell(ctx.db, {
        round,
        rowId: input.rowId,
        propertyId: input.propertyId,
        userId,
        value: input.value ?? null,
        properties: parseProperties(database.properties),
      });
      return afterReveal(ctx.db, database.pageId, effect);
    }),

  /** Say you are done answering (a round revealed all at once). View access. */
  submitRound: protectedProcedure
    .input(z.object({ roundId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { round, database } = await loadRoundForCaller(ctx.db, userId, input.roundId);
      return afterReveal(ctx.db, database.pageId, await submitRound(ctx.db, round, userId));
    }),

  /** Reveal now — one row, or the whole round. The starter or the page's owner. */
  revealRound: protectedProcedure
    .input(z.object({ roundId: z.string(), rowId: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { round, database } = await loadRoundForCaller(ctx.db, userId, input.roundId);
      assertCanManage(round, database.page.createdById, userId);
      return afterReveal(ctx.db, database.pageId, await revealEarly(ctx.db, round, userId, input.rowId));
    }),

  /** Vote again on a revealed row: a new attempt; the old answers are kept. The starter or the page's owner. */
  revoteRow: protectedProcedure
    .input(z.object({ roundId: z.string(), rowId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { round, database } = await loadRoundForCaller(ctx.db, userId, input.roundId);
      assertCanManage(round, database.page.createdById, userId);
      return afterReveal(ctx.db, database.pageId, await revoteRow(ctx.db, round, userId, input.rowId));
    }),

  /** Close the round: reveal what is in, stop taking answers. The starter or the page's owner. */
  closeRound: protectedProcedure
    .input(z.object({ roundId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { round, database } = await loadRoundForCaller(ctx.db, userId, input.roundId);
      assertCanManage(round, database.page.createdById, userId);
      return afterReveal(ctx.db, database.pageId, await closeRound(ctx.db, round, userId));
    }),

  /** Change who is in the round. A person removed loses their unrevealed answers, unseen. The starter or the page's owner. */
  updateRoundMembers: protectedProcedure
    .input(z.object({ roundId: z.string(), memberIds: z.array(z.string().min(1)).min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { round, database } = await loadRoundForCaller(ctx.db, userId, input.roundId);
      assertCanManage(round, database.page.createdById, userId);
      const effect = await setRoundMembers(ctx.db, round, {
        workspaceId: database.workspaceId,
        memberIds: input.memberIds,
        actorId: userId,
      });
      return afterReveal(ctx.db, database.pageId, effect);
    }),
};
