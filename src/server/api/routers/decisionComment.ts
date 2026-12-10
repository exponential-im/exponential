import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { TEXT_LIMITS, boundedText } from "~/lib/text-limits";
import { requireWorkspaceMembership } from "~/server/services/access";
import {
  decisionAccessSubjectSelect,
  ensureDecisionAccess,
  loadDecisionSubject,
} from "~/server/services/decisions/decisionSubject";
import { emitAfterResponse } from "~/server/services/notifications/emit/emitAfterResponse";
import { emitDecisionCommentMention } from "~/server/services/notifications/emit/mentionAdapters";

const authorSelect = {
  id: true,
  name: true,
  image: true,
  isAgent: true,
} as const;

const commentBody = boundedText("Comment", TEXT_LIMITS.LARGE, { min: 1 });

/**
 * Comments on a Decision: one flat thread under the record, the same
 * discussion Tickets and Pages have. A Decision keeps its body as Markdown
 * with no stored doc, so there are no anchored threads here (compare
 * `pageComment`).
 *
 * Bodies are Markdown (ADR-0017). View access is the commenting gate, through
 * the decision resolver: whoever can read a decision can discuss it, a
 * read-only viewer included (the same rule as Pages). A draft is visible only
 * to the people who may confirm it, so only they can comment on it. Editing
 * and deleting are author-only.
 *
 * `protectedProcedure`, not human-only: an agent that can read a decision may
 * comment on it, as it may on a Ticket. A comment changes nothing the record
 * says, so record integrity (ADR-0071) is not in play.
 */
export const decisionCommentRouter = createTRPCRouter({
  list: protectedProcedure
    .input(z.object({ workspaceId: z.string(), decisionId: z.string() }))
    .use(requireWorkspaceMembership("view"))
    .query(async ({ ctx, input }) => {
      const subject = await loadDecisionSubject(ctx.db, input.workspaceId, input.decisionId);
      await ensureDecisionAccess(ctx.db, ctx.session.user.id, subject, "view");
      const comments = await ctx.db.decisionComment.findMany({
        where: { decisionId: subject.id },
        include: { createdBy: { select: authorSelect } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      return comments ?? [];
    }),

  create: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string(),
        decisionId: z.string(),
        body: commentBody,
      }),
    )
    .use(requireWorkspaceMembership("view"))
    .mutation(async ({ ctx, input }) => {
      const subject = await loadDecisionSubject(ctx.db, input.workspaceId, input.decisionId);
      await ensureDecisionAccess(ctx.db, ctx.session.user.id, subject, "view");

      const comment = await ctx.db.decisionComment.create({
        data: {
          decisionId: subject.id,
          body: input.body,
          createdById: ctx.session.user.id,
        },
        include: { createdBy: { select: authorSelect } },
      });

      // After the response: notify mentioned people who can view the decision.
      emitAfterResponse(
        "decisionComment.mention",
        () =>
          emitDecisionCommentMention(ctx.db, {
            decisionId: subject.id,
            commentId: comment.id,
            commentContent: input.body,
            commentAuthorId: ctx.session.user.id,
          }),
        { decisionId: subject.id, commentId: comment.id },
      );

      return comment;
    }),

  update: protectedProcedure
    .input(z.object({ commentId: z.string(), body: commentBody }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.decisionComment.findFirst({
        where: { id: input.commentId, createdById: ctx.session.user.id },
        select: {
          id: true,
          body: true,
          decision: { select: decisionAccessSubjectSelect },
        },
      });
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Comment not found or not yours",
        });
      }
      // Authorship isn't enough: someone who has lost sight of the decision
      // (left the workspace, removed from its project) can't keep editing
      // comments on it. Deleting their own comment stays allowed.
      await ensureDecisionAccess(ctx.db, ctx.session.user.id, existing.decision, "view");

      const updated = await ctx.db.decisionComment.update({
        where: { id: input.commentId },
        data: { body: input.body },
        include: { createdBy: { select: authorSelect } },
      });

      // Passing the old body means people already notified aren't pinged again.
      emitAfterResponse(
        "decisionComment.mention",
        () =>
          emitDecisionCommentMention(ctx.db, {
            decisionId: existing.decision.id,
            commentId: updated.id,
            commentContent: input.body,
            commentAuthorId: ctx.session.user.id,
            previousContent: existing.body,
          }),
        { decisionId: existing.decision.id, commentId: updated.id },
      );

      return updated;
    }),

  delete: protectedProcedure
    .input(z.object({ commentId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.decisionComment.findFirst({
        where: { id: input.commentId, createdById: ctx.session.user.id },
        select: { id: true },
      });
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Comment not found or not yours",
        });
      }
      await ctx.db.decisionComment.delete({ where: { id: input.commentId } });
      return { success: true };
    }),
});
