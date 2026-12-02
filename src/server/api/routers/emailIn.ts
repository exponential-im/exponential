import { z } from "zod";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
  createEmailInAddress,
  deleteEmailInAddress,
  getEmailInAddress,
  rotateEmailInAddress,
} from "~/server/services/emailIn/addressService";

/**
 * emailIn router: a workspace's or project's Email-in address (D-0111).
 * Access is enforced in `addressService`; the procedures stay thin.
 */
const scopeInput = z.object({
  workspaceId: z.string().min(1),
  projectId: z.string().min(1).nullish(),
});

export const emailInRouter = createTRPCRouter({
  get: protectedProcedure.input(scopeInput).query(({ ctx, input }) =>
    getEmailInAddress(ctx.db, ctx.session.user.id, input),
  ),

  create: protectedProcedure.input(scopeInput).mutation(({ ctx, input }) =>
    createEmailInAddress(ctx.db, ctx.session.user.id, input),
  ),

  rotate: protectedProcedure.input(scopeInput).mutation(({ ctx, input }) =>
    rotateEmailInAddress(ctx.db, ctx.session.user.id, input),
  ),

  remove: protectedProcedure.input(scopeInput).mutation(({ ctx, input }) =>
    deleteEmailInAddress(ctx.db, ctx.session.user.id, input),
  ),
});
