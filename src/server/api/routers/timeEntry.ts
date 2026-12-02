import { MAX_RANGE_BOUNDARIES } from "~/server/services/timeEntry/rangeReport";
import { isValidDay, isValidTimeZone, rangeDayCount, zonedDayBoundaries } from "~/lib/time/rangeBoundaries";
import { z } from "zod";

import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "@prisma/client";
import { createTRPCRouter } from "~/server/api/trpc";
import {
  apiKeyMiddleware,
  resolveApiKeyCallerPrincipal,
  type ApiKeyCallerContext,
} from "~/server/api/middleware/apiKeyAuth";
import { TimeEntryService } from "~/server/services/timeEntry/TimeEntryService";
import {
  resolveTimerTarget,
  searchTimerTargets,
} from "~/server/services/timeEntry/timerTargets";
import {
  buildCycleAccessWhere,
  buildFeatureAccessWhere,
  buildTicketAccessWhere,
  buildTicketWriteWhere,
  canViewAction,
  getActionAccess,
  getProjectAccess,
  hasProjectAccess,
  isProjectInsider,
  getWorkspaceMembership,
  assertWorkspaceRole,
} from "~/server/services/access";
import { resolvePersonSubjectId } from "~/server/services/person/handle";

/**
 * Who a written entry belongs to (ADR-0061), from the verified principal
 * (`resolvePrincipal`; D-0016). A person writes their own time, `CONFIRMED`
 * by default. An agent (an External agent key, or an Assistant run's shadow
 * user) writes time that belongs to its OWNER, records itself as author, and
 * is forced to `PROPOSED` whatever it asked for. An agent acting for a person
 * (Zoe, the chat gateways, voice) writes the person's time, also `PROPOSED`:
 * confirming is the person's act. This carve-out exists only for the
 * explicit-bounds procedures below; `start`/`stop` stay principal-owned, but
 * the Timer follows the same rule: an entry an agent started or stopped is
 * `PROPOSED` (see `TimeEntryService.stop`).
 */
interface TimeEntryPrincipal {
  ownerUserId: string;
  createdByAgentId: string | null;
  /** An agent is acting (for itself or for the person), so what it writes is PROPOSED. */
  writesProposed: boolean;
}

async function resolveTimeEntryPrincipal(ctx: ApiKeyCallerContext): Promise<TimeEntryPrincipal> {
  const principal = await resolveApiKeyCallerPrincipal(ctx);
  switch (principal.kind) {
    case "human":
      return { ownerUserId: principal.userId, createdByAgentId: null, writesProposed: false };
    case "agent":
      return { ownerUserId: principal.ownerId, createdByAgentId: principal.agentId, writesProposed: true };
    case "agent_for_human":
      return { ownerUserId: principal.userId, createdByAgentId: null, writesProposed: true };
  }
}

/**
 * The OWNER must be able to view the Action — so an agent can only log time
 * on Actions its owner can see, never on ones only its shadow user reaches.
 */
async function assertOwnerCanViewAction(
  db: PrismaClient,
  ownerUserId: string,
  actionId: string,
): Promise<void> {
  const access = await getActionAccess(db, ownerUserId, actionId);
  if (!access || !canViewAction(access)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Action not found" });
  }
}

/**
 * Confirmation is a human act (ADR-0061), like `humanOnlyProcedure`: an
 * agent, or an agent acting for the person (Zoe, gateways, voice), is refused
 * whichever way it authenticated.
 */
async function assertHumanPrincipal(ctx: ApiKeyCallerContext): Promise<void> {
  const principal = await resolveApiKeyCallerPrincipal(ctx);
  if (principal.kind !== "human") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only a person can do this, signed in as themselves — agents (including Zoe) cannot",
    });
  }
}

/**
 * Workspace Time (`/w/<slug>/time`) is for the workspace's owners and admins:
 * other people's hours are organisational data, and these procedures read
 * them across every Project in the workspace, not only ones the caller is in.
 */
const WORKSPACE_TIME_ROLES = ["owner", "admin"] as const;

/**
 * The person an owner or admin is looking at on `/w/<slug>/time/<person>`.
 * `person` is a user id or a Person page handle (as on `/people/<person>`).
 * Only someone who is a member of the workspace, or has logged time in it,
 * resolves — anyone else is NOT_FOUND, whether or not they exist, so the page
 * cannot be used to look people up. What is read for them is always narrowed
 * to this workspace's entries.
 */
async function resolveWorkspaceTimeSubject(
  ctx: ApiKeyCallerContext,
  workspaceId: string,
  person: string,
): Promise<{ id: string; name: string | null; image: string | null; handle: string | null }> {
  await assertWorkspaceRole(ctx.db, ctx.userId, workspaceId, WORKSPACE_TIME_ROLES);
  const subjectId = await resolvePersonSubjectId(ctx.db, person);
  const subject = await ctx.db.user.findFirst({
    where: {
      id: subjectId,
      OR: [
        { workspaceMemberships: { some: { workspaceId } } },
        { timeEntries: { some: { workspaceId } } },
      ],
    },
    select: { id: true, name: true, image: true, handle: true },
  });
  if (!subject) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Person not found in this workspace" });
  }
  return subject;
}

/** A `/people/<segment>`-style reference: a user id or a Person page handle. */
const personRefInput = z.string().min(1).max(200);

/**
 * A range as `rangeReport` takes it: first and last day (inclusive) in the
 * caller's time zone, turned into local midnights on the server.
 */
const dayRangeFields = {
  from: z.string().refine(isValidDay, { message: "Not a day (yyyy-MM-dd)" }),
  to: z.string().refine(isValidDay, { message: "Not a day (yyyy-MM-dd)" }),
  timeZone: z.string().refine(isValidTimeZone, { message: "Unknown time zone" }),
};

/** Day boundaries for a `dayRangeFields` range, refusing one too long before building it. */
function dayRangeBoundaries(input: { from: string; to: string; timeZone: string }): Date[] {
  if (input.from > input.to) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "from must not be after to" });
  }
  if (rangeDayCount(input.from, input.to) + 1 > MAX_RANGE_BOUNDARIES) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Range too long: at most about 13 months" });
  }
  return zonedDayBoundaries(input.from, input.to, input.timeZone);
}

const splitModeInput = z.object({ mode: z.enum(["session", "workspace", "primary"]) });

/**
 * The split an owner or admin reads someone's time with. "Primary" can only
 * mean this workspace here: the person's own primary-workspace choice lives
 * in their browser, and naming another workspace would read time outside it.
 */
function workspaceSplit(
  split: { mode: "session" | "workspace" | "primary" } | undefined,
  workspaceId: string,
): { mode: "session" | "workspace" | "primary"; primaryWorkspaceId: string | null } | undefined {
  if (!split) return undefined;
  return { mode: split.mode, primaryWorkspaceId: split.mode === "primary" ? workspaceId : null };
}

const explicitEntryInput = z
  .object({
    actionId: z.string(),
    startedAt: z.coerce.date(),
    endedAt: z.coerce.date(),
    // "meeting": Proposed time for a recorded Meeting the person attended (decision 2026-11-29).
    source: z.enum(["manual", "claude-desktop", "agent-run", "meeting"]).default("manual"),
    status: z.enum(["PROPOSED", "CONFIRMED"]).optional(),
    sourceRef: z.string().min(1).max(500).optional(),
    note: z.string().max(1000).optional(),
    /** How sure the writer was of the Action placement; only "high" is auto-confirmable (ADR-0088). */
    placementConfidence: z.enum(["high", "medium", "low"]).optional(),
  })
  .refine((v) => v.endedAt.getTime() > v.startedAt.getTime(), {
    message: "endedAt must be after startedAt",
    path: ["endedAt"],
  });

export const timeEntryRouter = createTRPCRouter({
  /**
   * Create a completed entry with explicit bounds. Never touches the running
   * Timer. Under an agent key the entry belongs to the agent's owner and is
   * `PROPOSED`; a human's entry defaults to `CONFIRMED`.
   */
  create: apiKeyMiddleware
    .input(explicitEntryInput)
    .mutation(async ({ ctx, input }) => {
      const principal = await resolveTimeEntryPrincipal(ctx);
      await assertOwnerCanViewAction(ctx.db, principal.ownerUserId, input.actionId);

      const service = new TimeEntryService(ctx.db);
      return service.create({
        userId: principal.ownerUserId,
        actionId: input.actionId,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        source: input.source,
        status: principal.writesProposed ? "PROPOSED" : (input.status ?? "CONFIRMED"),
        sourceRef: input.sourceRef,
        note: input.note,
        createdByAgentId: principal.createdByAgentId,
        placementConfidence: input.placementConfidence ?? null,
      });
    }),

  start: apiKeyMiddleware
    .input(
      z
        .object({
          actionId: z.string().optional(),
          /** Log against a Ticket (the plugin's "What's this for?" picker). */
          ticketId: z.string().optional(),
          typedTitle: z.string().optional(),
          projectId: z.string().nullish(),
          workspaceId: z.string().nullish(),
        })
        .refine((v) => !v.ticketId || (!v.actionId && !v.projectId), {
          message: "ticketId cannot be combined with actionId or projectId",
          path: ["ticketId"],
        }),
    )
    .mutation(async ({ ctx, input }) => {
      // Access enforcement at the router layer (the service is access-agnostic
      // for testability). Three cases:
      //   1. Attaching to an existing action  → check viewAction on that id.
      //   2. Logging against a ticket         → it mints an Action on the
      //      Ticket, so a workspace WRITE role via the ticket's product:
      //      NOT_FOUND when the ticket is out of sight, FORBIDDEN for a viewer.
      //   3. Creating a new action            → check workspace + project
      //      access on caller-provided IDs so a guessed id can't be used to
      //      mint actions in a workspace/project the user can't reach.
      if (input.ticketId) {
        const [visible, writable] = await Promise.all([
          ctx.db.ticket.findFirst({
            where: { AND: [{ id: input.ticketId }, buildTicketAccessWhere(ctx.userId)] },
            select: { id: true },
          }),
          ctx.db.ticket.findFirst({
            where: { AND: [{ id: input.ticketId }, buildTicketWriteWhere(ctx.userId)] },
            select: { id: true },
          }),
        ]);
        if (!visible) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
        }
        if (!writable) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "You need owner, admin, or member access to this workspace to log time on its tickets.",
          });
        }
      } else if (input.actionId) {
        const access = await getActionAccess(
          ctx.db,
          ctx.userId,
          input.actionId,
        );
        if (!access) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Action not found",
          });
        }
        if (!canViewAction(access)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Cannot track time on an action you can't access",
          });
        }
      } else {
        if (input.workspaceId) {
          const membership = await getWorkspaceMembership(
            ctx.db,
            ctx.userId,
            input.workspaceId,
          );
          if (!membership) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Cannot track time in this workspace",
            });
          }
        }
        if (input.projectId) {
          const projectAccess = await getProjectAccess(
            ctx.db,
            ctx.userId,
            input.projectId,
          );
          if (!projectAccess || !hasProjectAccess(projectAccess)) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Cannot track time on this project",
            });
          }
        }
      }

      // A Timer an agent operates (Zoe acting for the person) writes
      // Proposed time, like `create` (ADR-0061, ADR-0070).
      const principal = await resolveApiKeyCallerPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.start({
        userId: ctx.userId,
        actionId: input.actionId,
        ticketId: input.ticketId,
        typedTitle: input.typedTitle,
        projectId: input.projectId ?? null,
        workspaceId: input.workspaceId ?? null,
        agentActing: principal.kind !== "human",
      });
    }),

  /**
   * The plugin timer's "What's this for?" picker: Tickets and Projects the
   * caller can log time against in one workspace, grouped. An empty query
   * returns suggestions (in-flight current-cycle tickets first). See
   * `timerTargets.ts` for ordering and access.
   */
  searchTargets: apiKeyMiddleware
    .input(
      z.object({
        workspaceId: z.string(),
        query: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(25).optional(),
      }),
    )
    .query(async ({ ctx, input }) =>
      searchTimerTargets(ctx.db, ctx.userId, {
        workspaceId: input.workspaceId,
        query: input.query,
        limit: input.limit,
      }),
    ),

  /**
   * The Ticket or Project the plugin's active tab shows, to prefill the
   * picker: an Exponential ticket or project page, or a GitHub PR linked to
   * a ticket. Null when there is none or the caller can't see it.
   */
  resolveTarget: apiKeyMiddleware
    .input(z.object({ url: z.string().max(2048) }))
    .query(async ({ ctx, input }) => resolveTimerTarget(ctx.db, ctx.userId, input.url)),

  /**
   * Idempotent create keyed on `(owner, sourceRef)`: re-running the Daily
   * worklog updates a PROPOSED entry in place and leaves a CONFIRMED one
   * alone. Same principal rules as `create`.
   */
  upsertBySourceRef: apiKeyMiddleware
    .input(
      explicitEntryInput.innerType().extend({ sourceRef: z.string().min(1).max(500) }).refine(
        (v) => v.endedAt.getTime() > v.startedAt.getTime(),
        { message: "endedAt must be after startedAt", path: ["endedAt"] },
      ),
    )
    .mutation(async ({ ctx, input }) => {
      const principal = await resolveTimeEntryPrincipal(ctx);
      await assertOwnerCanViewAction(ctx.db, principal.ownerUserId, input.actionId);

      const service = new TimeEntryService(ctx.db);
      return service.upsertBySourceRef({
        userId: principal.ownerUserId,
        actionId: input.actionId,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        source: input.source,
        status: principal.writesProposed ? "PROPOSED" : (input.status ?? "CONFIRMED"),
        sourceRef: input.sourceRef,
        note: input.note,
        createdByAgentId: principal.createdByAgentId,
        placementConfidence: input.placementConfidence ?? null,
      });
    }),

  /**
   * Confirm a day's Proposed time. `date` is the START of the day in the
   * caller's timezone (the client sends local midnight); the window is the
   * 24 hours from it. Human-only: confirmation turns a guess into a fact,
   * so an agent principal is FORBIDDEN whichever way it authenticated.
   */
  confirmDay: apiKeyMiddleware
    .input(
      z.object({
        date: z.coerce.date(),
        workspaceId: z.string().nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertHumanPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.confirmDay({
        userId: ctx.userId,
        dayStart: input.date,
        dayEnd: new Date(input.date.getTime() + 24 * 60 * 60 * 1000),
        workspaceId: input.workspaceId ?? null,
      });
    }),

  /** Whether the person has opted in to auto-confirm (ADR-0088). */
  getAutoConfirm: apiKeyMiddleware.query(async ({ ctx }) => {
    const principal = await resolveTimeEntryPrincipal(ctx);
    const user = await ctx.db.user.findUnique({
      where: { id: principal.ownerUserId },
      select: { timeAutoConfirm: true },
    });
    return { enabled: user?.timeAutoConfirm ?? false };
  }),

  /**
   * Opt in or out of auto-confirm: high-confidence Proposed time untouched
   * for 48h is confirmed by the hourly cron (ADR-0088). Human-only — it hands
   * confirmation to a rule, which only the person can decide.
   */
  setAutoConfirm: apiKeyMiddleware
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await assertHumanPrincipal(ctx);
      await ctx.db.user.update({
        where: { id: ctx.userId },
        data: { timeAutoConfirm: input.enabled },
      });
      return { enabled: input.enabled };
    }),

  /**
   * The day view's and the Daily summary's numbers. `date` is the START of
   * the day in the caller's timezone. An agent key reads its OWNER's day
   * (the data is the owner's, ADR-0061); a human reads their own.
   */
  dayReport: apiKeyMiddleware
    .input(
      z.object({
        date: z.coerce.date(),
        workspaceId: z.string().nullish(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const principal = await resolveTimeEntryPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.dayReport({
        userId: principal.ownerUserId,
        dayStart: input.date,
        dayEnd: new Date(input.date.getTime() + 24 * 60 * 60 * 1000),
        workspaceId: input.workspaceId ?? null,
      });
    }),

  /**
   * Week, custom-range and Month totals as calendar time (ticket 1033
   * icy.mango): each minute counted once, overlaps split evenly. `boundaries`
   * are the day starts in the caller's timezone plus the end of the last day,
   * so day i is `[boundaries[i], boundaries[i+1])`. With `workspaceId`, every
   * figure is that workspace's share. An agent key reads its OWNER's time.
   */
  rangeReport: apiKeyMiddleware
    .input(
      z
        .object({
          // First and last day (inclusive) in the caller's timezone; the server
          // turns them into local midnights, so a year stays a short GET URL.
          from: z.string().refine(isValidDay, { message: "Not a day (yyyy-MM-dd)" }),
          to: z.string().refine(isValidDay, { message: "Not a day (yyyy-MM-dd)" }),
          timeZone: z.string().refine(isValidTimeZone, { message: "Unknown time zone" }),
          workspaceId: z.string().nullish(),
          confirmedOnly: z.boolean().optional(),
          // How a minute shared by several entries is divided (dayReport.ts).
          split: z
            .object({
              mode: z.enum(["session", "workspace", "primary"]),
              primaryWorkspaceId: z.string().nullish(),
            })
            .optional(),
        })
        // Up to ~13 months: a year for a client report, with slack for a
        // range picked from mid-month to mid-month.
        .refine((v) => v.from <= v.to, { message: "from must not be after to", path: ["to"] }),
    )
    .query(async ({ ctx, input }) => {
      // Checked on the two dates, before any boundary is built: a span of
      // centuries is refused without looping over it.
      if (rangeDayCount(input.from, input.to) + 1 > MAX_RANGE_BOUNDARIES) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Range too long: at most about 13 months" });
      }
      const boundaries = zonedDayBoundaries(input.from, input.to, input.timeZone);
      const principal = await resolveTimeEntryPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.rangeReport({
        userId: principal.ownerUserId,
        boundaries,
        workspaceId: input.workspaceId ?? null,
        confirmedOnly: input.confirmedOnly ?? false,
        split: input.split,
      });
    }),

  /**
   * Remember where a conversation title belongs (Daily worklog V4): the next
   * Action upserted with this exact title and no Project or Ticket lands
   * there without a click. One rule per person and title; saving again
   * replaces it. Human-only — the picker is the person's own choice.
   */
  rememberResolution: apiKeyMiddleware
    .input(
      z
        .object({
          titlePattern: z.string().trim().min(1).max(500),
          projectId: z.string().nullish(),
          ticketId: z.string().nullish(),
        })
        .refine((v) => !!v.projectId !== !!v.ticketId, {
          message: "Pass exactly one of projectId or ticketId",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertHumanPrincipal(ctx);
      if (input.projectId) {
        const access = await getProjectAccess(ctx.db, ctx.userId, input.projectId);
        if (!access || !hasProjectAccess(access)) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
        }
      }
      if (input.ticketId) {
        const ticket = await ctx.db.ticket.findUnique({
          where: { id: input.ticketId },
          select: { product: { select: { workspaceId: true } } },
        });
        const membership = ticket
          ? await getWorkspaceMembership(ctx.db, ctx.userId, ticket.product.workspaceId)
          : null;
        if (!ticket || !membership) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
        }
      }
      return ctx.db.timeResolutionRule.upsert({
        where: { userId_titlePattern: { userId: ctx.userId, titlePattern: input.titlePattern } },
        create: {
          userId: ctx.userId,
          titlePattern: input.titlePattern,
          projectId: input.projectId ?? null,
          ticketId: input.ticketId ?? null,
        },
        update: { projectId: input.projectId ?? null, ticketId: input.ticketId ?? null },
      });
    }),

  stop: apiKeyMiddleware
    .input(
      z
        .object({
          entryId: z.string().optional(),
        })
        .optional(),
    )
    .mutation(async ({ ctx, input }) => {
      // Stopping is choosing the entry's end: under an agent it is Proposed
      // time the person confirms with their day (ADR-0061, ADR-0070).
      const principal = await resolveApiKeyCallerPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.stop({
        userId: ctx.userId,
        entryId: input?.entryId,
        agentActing: principal.kind !== "human",
      });
    }),

  update: apiKeyMiddleware
    .input(
      z
        .object({
          entryId: z.string(),
          startedAt: z.date().optional(),
          endedAt: z.date().nullable().optional(),
          actionId: z.string().optional(),
        })
        .refine(
          (v) =>
            v.startedAt !== undefined ||
            v.endedAt !== undefined ||
            v.actionId !== undefined,
          { message: "At least one field must be provided" },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      // If reassigning, enforce access on the target action.
      if (input.actionId) {
        const access = await getActionAccess(
          ctx.db,
          ctx.userId,
          input.actionId,
        );
        if (!access) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Target action not found",
          });
        }
        if (!canViewAction(access)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Cannot reassign time entry to an inaccessible action",
          });
        }
      }
      // Editing Proposed time confirms it (ADR-0061) — a person's act. Zoe
      // can correct it for them, but it stays PROPOSED, and she cannot touch
      // time the person already confirmed (ADR-0070).
      const principal = await resolveApiKeyCallerPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.update({
        userId: ctx.userId,
        entryId: input.entryId,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        actionId: input.actionId,
        agentActing: principal.kind !== "human",
      });
    }),

  delete: apiKeyMiddleware
    .input(z.object({ entryId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Zoe may discard Proposed time or cancel a running Timer; deleting
      // completed CONFIRMED time is the person's call (ADR-0061, ADR-0070).
      const principal = await resolveApiKeyCallerPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.delete({
        userId: ctx.userId,
        entryId: input.entryId,
        agentActing: principal.kind !== "human",
      });
    }),

  getActive: apiKeyMiddleware.query(async ({ ctx }) => {
    const service = new TimeEntryService(ctx.db);
    return service.getActive({ userId: ctx.userId });
  }),

  listByDateRange: apiKeyMiddleware
    .input(
      z
        .object({
          startDate: z.date(),
          endDate: z.date(),
          workspaceId: z.string().nullish(),
        })
        .refine((v) => v.startDate < v.endDate, {
          message: "startDate must be before endDate",
          path: ["endDate"],
        }),
    )
    .query(async ({ ctx, input }) => {
      // An agent key lists its OWNER's entries — the day it writes into
      // (ADR-0061); the shadow user has no time of its own.
      const principal = await resolveTimeEntryPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.listByDateRange({
        userId: principal.ownerUserId,
        startDate: input.startDate,
        endDate: input.endDate,
        workspaceId: input.workspaceId ?? null,
      });
    }),

  /**
   * Workspace Time: each person's time in the workspace over a range, as
   * their own `/time` totals it, and the team's sum. Owners and admins only.
   * The range is given as for `rangeReport`.
   */
  workspaceReport: apiKeyMiddleware
    .input(
      z.object({
        workspaceId: z.string(),
        ...dayRangeFields,
        split: splitModeInput.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const boundaries = dayRangeBoundaries(input);
      await assertWorkspaceRole(ctx.db, ctx.userId, input.workspaceId, WORKSPACE_TIME_ROLES);
      const service = new TimeEntryService(ctx.db);
      return service.workspaceRangeReport({
        workspaceId: input.workspaceId,
        boundaries,
        split: workspaceSplit(input.split, input.workspaceId),
      });
    }),

  /**
   * One member's `rangeReport` for this workspace — the totals, day rows and
   * reports their `/time` shows with the workspace picked. Its
   * `byWorkspace` is cut to this workspace: how the rest of their time is
   * spread is not this workspace's business.
   */
  memberRangeReport: apiKeyMiddleware
    .input(
      z.object({
        workspaceId: z.string(),
        person: personRefInput,
        ...dayRangeFields,
        confirmedOnly: z.boolean().optional(),
        split: splitModeInput.optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const boundaries = dayRangeBoundaries(input);
      const subject = await resolveWorkspaceTimeSubject(ctx, input.workspaceId, input.person);
      const service = new TimeEntryService(ctx.db);
      const report = await service.rangeReport({
        userId: subject.id,
        boundaries,
        workspaceId: input.workspaceId,
        confirmedOnly: input.confirmedOnly ?? false,
        split: workspaceSplit(input.split, input.workspaceId),
      });
      return {
        ...report,
        byWorkspace: report.byWorkspace.filter((w) => w.workspaceId === input.workspaceId),
      };
    }),

  /** Who `/w/<slug>/time/<person>` is about: name and avatar for its header. */
  memberProfile: apiKeyMiddleware
    .input(z.object({ workspaceId: z.string(), person: personRefInput }))
    .query(async ({ ctx, input }) => {
      return resolveWorkspaceTimeSubject(ctx, input.workspaceId, input.person);
    }),

  /**
   * One member's entries in this workspace — the list `/time` shows its owner,
   * read by an owner or admin. Never another workspace's entries.
   */
  memberListByDateRange: apiKeyMiddleware
    .input(
      z
        .object({
          workspaceId: z.string(),
          person: personRefInput,
          startDate: z.date(),
          endDate: z.date(),
        })
        .refine((v) => v.startDate < v.endDate, {
          message: "startDate must be before endDate",
          path: ["endDate"],
        }),
    )
    .query(async ({ ctx, input }) => {
      const subject = await resolveWorkspaceTimeSubject(ctx, input.workspaceId, input.person);
      const service = new TimeEntryService(ctx.db);
      return service.listByDateRange({
        userId: subject.id,
        startDate: input.startDate,
        endDate: input.endDate,
        workspaceId: input.workspaceId,
      });
    }),

  /** One member's day in this workspace — `dayReport`, read by an owner or admin. */
  memberDayReport: apiKeyMiddleware
    .input(
      z.object({
        workspaceId: z.string(),
        person: personRefInput,
        date: z.coerce.date(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const subject = await resolveWorkspaceTimeSubject(ctx, input.workspaceId, input.person);
      const service = new TimeEntryService(ctx.db);
      return service.dayReport({
        userId: subject.id,
        dayStart: input.date,
        dayEnd: new Date(input.date.getTime() + 24 * 60 * 60 * 1000),
        workspaceId: input.workspaceId,
      });
    }),

  /**
   * Everyone's logged time on a Project, in total and per person — the
   * project Time tab. Other people's hours are organisational data, so this
   * needs a membership path to the project: public visibility is not enough.
   */
  projectSummary: apiKeyMiddleware
    .input(z.object({ projectId: z.string() }))
    .query(async ({ ctx, input }) => {
      const access = await getProjectAccess(ctx.db, ctx.userId, input.projectId);
      if (!access || !isProjectInsider(access)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      }
      const service = new TimeEntryService(ctx.db);
      return service.projectReport({ projectId: input.projectId });
    }),

  /**
   * Everyone's logged time on a Ticket, in total and per person. Tickets
   * have no members of their own, so workspace membership via the ticket's
   * product is the membership path (guests denied, as for reading tickets).
   */
  ticketSummary: apiKeyMiddleware
    .input(z.object({ ticketId: z.string() }))
    .query(async ({ ctx, input }) => {
      const ticket = await ctx.db.ticket.findFirst({
        where: { AND: [{ id: input.ticketId }, buildTicketAccessWhere(ctx.userId)] },
        select: { id: true },
      });
      if (!ticket) throw new TRPCError({ code: "NOT_FOUND", message: "Ticket not found" });
      return new TimeEntryService(ctx.db).ticketReport({ ticketId: ticket.id });
    }),

  /** Everyone's logged time on a Feature's tickets. Same access as tickets. */
  featureSummary: apiKeyMiddleware
    .input(z.object({ featureId: z.string() }))
    .query(async ({ ctx, input }) => {
      const feature = await ctx.db.feature.findFirst({
        where: { AND: [{ id: input.featureId }, buildFeatureAccessWhere(ctx.userId)] },
        select: { id: true },
      });
      if (!feature) throw new TRPCError({ code: "NOT_FOUND", message: "Feature not found" });
      return new TimeEntryService(ctx.db).featureReport({ featureId: feature.id });
    }),

  /**
   * Everyone's time logged inside a Cycle's window on its product's tickets
   * (see `TimeEntryService.cycleReport` for why it is by date, not cycleId).
   */
  cycleSummary: apiKeyMiddleware
    .input(z.object({ cycleId: z.string() }))
    .query(async ({ ctx, input }) => {
      const cycle = await ctx.db.list.findFirst({
        where: { AND: [{ id: input.cycleId }, buildCycleAccessWhere(ctx.userId)] },
        select: { productId: true, workspaceId: true, startDate: true, endDate: true },
      });
      if (!cycle) throw new TRPCError({ code: "NOT_FOUND", message: "Cycle not found" });
      return new TimeEntryService(ctx.db).cycleReport(cycle);
    }),

  /**
   * The caller's entries on one Action, newest first — the action editor's
   * Time section. Scoped to the principal's own rows, so no Action access
   * check is needed: it can only ever return time the owner logged.
   */
  listByAction: apiKeyMiddleware
    .input(
      z.object({
        actionId: z.string(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const principal = await resolveTimeEntryPrincipal(ctx);
      const service = new TimeEntryService(ctx.db);
      return service.listByAction({
        userId: principal.ownerUserId,
        actionId: input.actionId,
        limit: input.limit,
      });
    }),

  listRecent: apiKeyMiddleware
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(20),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const service = new TimeEntryService(ctx.db);
      return service.listRecent({
        userId: ctx.userId,
        limit: input?.limit,
      });
    }),
});
