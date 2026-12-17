/**
 * The project driver switch (feature "Project driver", V1).
 *
 * Only the project's DRI turns the driver on; the DRI or a workspace admin
 * turns it off. An agent principal is refused by the procedure
 * (`humanOnlyProcedure`), and again here through `isAssistantUser` so that a
 * caller outside tRPC cannot skip it.
 *
 * Turning it on also makes the DRI's desk in the project's workspace on first
 * need: the standing Action "Drive my projects", assigned only to the DRI's
 * Assistant, on which the morning project check runs.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

import { assertWorkspaceRole } from "~/server/services/access/resolvers/workspaceResolver";
import { isAssistantUser } from "~/server/services/access/assistantLimits";
import { resolveAssistantForUser } from "~/server/services/assistant/resolveAssistant";

type Db = PrismaClient;

/** At most this many enabled drivers for one person. */
export const MAX_DRIVEN_PROJECTS = 10;

/** `Action.sourceType` of a desk's standing Action. */
export const DRIVER_DESK_SOURCE_TYPE = "project_driver_desk";

export const DRIVER_DESK_ACTION_NAME = "Drive my projects";

export const DRIVER_PAUSED_REASONS = ["dri_changed", "allowance", "not_eligible"] as const;
export type DriverPausedReason = (typeof DRIVER_PAUSED_REASONS)[number];

function refuse(message: string): never {
  throw new TRPCError({ code: "FORBIDDEN", message });
}

/**
 * Why the driver cannot be turned on for this project by this caller, or
 * null when it can. The same checks `enableDriver` makes, for the switch to
 * show its reason before anyone clicks.
 */
export async function whyDriverCannotStart(
  db: Db,
  userId: string,
  projectId: string,
): Promise<string | null> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, driId: true, status: true, workspaceId: true },
  });
  if (!project) return "This project does not exist.";
  if (!project.driId) return "This project has no DRI. Name a DRI first.";
  if (project.driId !== userId) return "Only the project's DRI can turn on the driver.";
  if (project.status !== "ACTIVE") return "The driver works only on an active project.";
  if (!project.workspaceId) return "The driver works only on a project in a workspace.";

  const assistant = await resolveAssistantForUser(db, userId);
  if (!assistant) return "You have no Assistant. Set one up first.";
  const agent = await db.externalAgent.findUnique({
    where: { id: assistant.externalAgentId },
    select: { shadowUserId: true },
  });
  const membership = agent
    ? await db.workspaceUser.findFirst({
        where: { userId: agent.shadowUserId, workspaceId: project.workspaceId },
        select: { id: true },
      })
    : null;
  if (!membership) return "Your Assistant has not joined this project's workspace.";

  const enabledElsewhere = await db.projectDriver.count({
    where: { enabledById: userId, enabled: true, projectId: { not: projectId } },
  });
  if (enabledElsewhere >= MAX_DRIVEN_PROJECTS) {
    return `You already drive ${MAX_DRIVEN_PROJECTS} projects, the most for one person. Turn one off first.`;
  }
  return null;
}

/** Turn the driver on. Returns the stored driver row. */
export async function enableDriver(db: Db, userId: string, projectId: string) {
  if (await isAssistantUser(db, userId)) {
    refuse("Only a person can turn on the project driver.");
  }
  const reason = await whyDriverCannotStart(db, userId, projectId);
  if (reason) refuse(reason);

  const project = await db.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { workspaceId: true },
  });
  const workspaceId = project.workspaceId!;
  const assistant = (await resolveAssistantForUser(db, userId))!;
  const agent = await db.externalAgent.findUniqueOrThrow({
    where: { id: assistant.externalAgentId },
    select: { shadowUserId: true },
  });

  return db.$transaction(async (tx) => {
    // Lock the project row and check again: `onDriChange` takes the same lock,
    // so a DRI change that lands while this request is in flight either sees
    // the driver on (and turns it off) or makes this check refuse.
    await lockProject(tx, projectId);
    const current = await tx.project.findUnique({
      where: { id: projectId },
      select: { driId: true, status: true, workspaceId: true },
    });
    if (current?.driId !== userId) refuse("Only the project's DRI can turn on the driver.");
    if (current.status !== "ACTIVE") refuse("The driver works only on an active project.");
    // The Assistant's membership was checked for this workspace: a move since then refuses.
    if (current.workspaceId !== workspaceId) {
      refuse("The project moved to another workspace. Try again.");
    }
    const member = await tx.workspaceUser.findFirst({
      where: { userId: agent.shadowUserId, workspaceId },
      select: { id: true },
    });
    if (!member) refuse("Your Assistant has not joined this project's workspace.");
    // The 10-project limit, counted again under a lock on the DRI's user row so
    // two enables on different projects cannot both pass it.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const enabledElsewhere = await tx.projectDriver.count({
      where: { enabledById: userId, enabled: true, projectId: { not: projectId } },
    });
    if (enabledElsewhere >= MAX_DRIVEN_PROJECTS) {
      refuse(`You already drive ${MAX_DRIVEN_PROJECTS} projects, the most for one person. Turn one off first.`);
    }
    await ensureDesk(tx, userId, workspaceId, agent.shadowUserId);
    return tx.projectDriver.upsert({
      where: { projectId },
      create: { projectId, enabledById: userId },
      update: { enabled: true, enabledById: userId, enabledAt: new Date(), pausedReason: null },
    });
  });
}

/** Row lock on the project, shared with `onDriChange`. */
export async function lockProject(tx: Prisma.TransactionClient, projectId: string) {
  await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`;
}

/** The desk of (user, workspace), made with its standing Action when missing. */
async function ensureDesk(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId: string,
  assistantUserId: string,
) {
  const existing = await tx.projectDriverDesk.findUnique({
    where: { userId_workspaceId: { userId, workspaceId } },
  });
  if (existing) return existing;
  const action = await tx.action.create({
    data: {
      name: DRIVER_DESK_ACTION_NAME,
      description:
        "Your Assistant runs the morning project check on this Action for the projects you let it drive in this workspace.",
      createdById: userId,
      workspaceId,
      sourceType: DRIVER_DESK_SOURCE_TYPE,
      isAutoScheduled: false,
      assignees: { create: { userId: assistantUserId } },
    },
    select: { id: true },
  });
  return tx.projectDriverDesk.create({
    data: { userId, workspaceId, actionId: action.id },
  });
}

/** Turn the driver off: the DRI or a workspace owner or admin. */
export async function disableDriver(db: Db, userId: string, projectId: string) {
  if (await isAssistantUser(db, userId)) {
    refuse("Only a person can turn off the project driver.");
  }
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { driId: true, workspaceId: true, driver: { select: { id: true } } },
  });
  if (!project) refuse("This project does not exist.");
  let allowed = project.driId === userId;
  if (!allowed && project.workspaceId) {
    allowed = await assertWorkspaceRole(db, userId, project.workspaceId, ["owner", "admin"]).then(
      () => true,
      () => false,
    );
  }
  if (!allowed) refuse("Only the project's DRI or a workspace admin can turn off the driver.");
  if (!project.driver) return null;
  // The lock `enableDriver` takes: an enable in flight cannot overwrite this.
  return db.$transaction(async (tx) => {
    await lockProject(tx, projectId);
    return tx.projectDriver.update({
      where: { projectId },
      data: { enabled: false, pausedReason: null },
    });
  });
}
