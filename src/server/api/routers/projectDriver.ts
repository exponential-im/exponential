import { z } from "zod";

import { createTRPCRouter, humanOnlyProcedure, protectedProcedure } from "~/server/api/trpc";
import { requireProjectAccess } from "~/server/services/access";
import {
  disableDriver,
  enableDriver,
  whyDriverCannotStart,
} from "~/server/services/projectDriver/toggle";

/**
 * The project driver (feature "Project driver"): a project's DRI lets their
 * Assistant keep the project moving. On or off, no modes.
 */
export const projectDriverRouter = createTRPCRouter({
  /**
   * The driver's state for the project panel, for everyone who can see the
   * project. `canEnable`/`whyNot` describe the switch for the caller.
   */
  get: protectedProcedure
    .input(z.object({ projectId: z.string() }))
    .use(requireProjectAccess("view"))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const project = await ctx.db.project.findUniqueOrThrow({
        where: { id: input.projectId },
        select: {
          driId: true,
          nextActionDate: true,
          driver: {
            select: {
              enabled: true,
              enabledAt: true,
              pausedReason: true,
              nextMove: true,
              waitingOn: true,
              waitingOnText: true,
              waitingOnUserId: true,
              lastCheckedAt: true,
            },
          },
        },
      });
      const isDri = project.driId === userId;
      const waitingOnUser = project.driver?.waitingOnUserId
        ? await ctx.db.user.findUnique({
            where: { id: project.driver.waitingOnUserId },
            select: { id: true, name: true },
          })
        : null;
      return {
        isDri,
        enabled: project.driver?.enabled ?? false,
        pausedReason: project.driver?.pausedReason ?? null,
        nextMove: project.driver?.nextMove ?? null,
        waitingOn: project.driver?.waitingOn ?? null,
        waitingOnText: project.driver?.waitingOnText ?? null,
        waitingOnUser,
        lastCheckedAt: project.driver?.lastCheckedAt ?? null,
        wakeUpDate: project.nextActionDate,
        whyNot: isDri && !project.driver?.enabled
          ? await whyDriverCannotStart(ctx.db, userId, input.projectId)
          : null,
      };
    }),

  /** Turn the driver on. Only the DRI, as a person. */
  enable: humanOnlyProcedure
    .input(z.object({ projectId: z.string() }))
    .use(requireProjectAccess("view"))
    .mutation(async ({ ctx, input }) => {
      const driver = await enableDriver(ctx.db, ctx.session.user.id, input.projectId);
      return { enabled: driver.enabled };
    }),

  /** Turn the driver off. The DRI or a workspace admin, as a person. */
  disable: humanOnlyProcedure
    .input(z.object({ projectId: z.string() }))
    .use(requireProjectAccess("view"))
    .mutation(async ({ ctx, input }) => {
      await disableDriver(ctx.db, ctx.session.user.id, input.projectId);
      return { enabled: false };
    }),
});
