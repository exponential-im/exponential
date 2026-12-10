import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { getProjectAccess, hasProjectAccess, requireProjectAccess } from "~/server/services/access";
import { PROJECT_UPDATE_HEALTH_VALUES } from "~/lib/projectUpdate";

const authorSelect = { select: { id: true, name: true, image: true } } as const;

/**
 * Project updates: the short posted status ("where it stands") at the top of
 * the Overview's Status card. Posted by a person or an agent, never generated
 * on page load, so each one carries its author and its date.
 */
export const projectUpdateRouter = createTRPCRouter({
  list: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        limit: z.number().int().min(1).max(50).default(10),
      }),
    )
    .use(requireProjectAccess("view"))
    .query(async ({ ctx, input }) => {
      return ctx.db.projectUpdate.findMany({
        where: { projectId: input.projectId },
        include: { author: authorSelect },
        orderBy: { createdAt: "desc" },
        take: input.limit,
      });
    }),

  add: protectedProcedure
    .input(
      z.object({
        projectId: z.string(),
        content: z.string().trim().min(1).max(10000),
        health: z.enum(PROJECT_UPDATE_HEALTH_VALUES),
      }),
    )
    .use(requireProjectAccess("edit"))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.projectUpdate.create({
        data: {
          projectId: input.projectId,
          authorId: ctx.session.user.id,
          content: input.content,
          health: input.health,
        },
        include: { author: authorSelect },
      });
    }),

  /**
   * Only the author removes an update; others post a newer one. The author
   * must still be able to see the project: someone removed from it keeps no
   * way to write to it.
   */
  delete: protectedProcedure
    .input(z.object({ updateId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const update = await ctx.db.projectUpdate.findFirst({
        where: { id: input.updateId, authorId: ctx.session.user.id },
        select: { id: true, projectId: true },
      });
      const access = update
        ? await getProjectAccess(ctx.db, ctx.session.user.id, update.projectId)
        : null;
      if (!update || !access || !hasProjectAccess(access)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Update not found or not yours" });
      }
      return ctx.db.projectUpdate.delete({ where: { id: update.id } });
    }),
});
