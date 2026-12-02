/**
 * Email-in addresses (D-0111): one per workspace and at most one per project,
 * each an inbound `ChannelLink` with provider `"email"` whose `externalId` is
 * the random token in `<token>@<inbound domain>`. ADR-0023's routing rule
 * holds: the link maps the address to its workspace (and project); the
 * inbound webhook resolves it with `resolveChannelLink`.
 *
 * Who may do what:
 * - Workspace address: any workspace member sees it; owners and admins create,
 *   rotate and delete it.
 * - Project address: anyone with insider access to the project sees it;
 *   project editors create, rotate and delete it.
 *
 * Seeing the address is not enough to use it: the webhook also requires the
 * sender to be a member of the workspace with SPF and DKIM passing.
 */
import { randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

import {
  EMAIL_IN_PROVIDER,
  emailInboundDomain,
  formatEmailInAddress,
  generateEmailInToken,
} from "~/lib/emailIn/address";
import {
  canEditProject,
  getProjectAccess,
  getWorkspaceMembership,
  isProjectInsider,
  projectAccessDeniedError,
} from "~/server/services/access";
import { INBOUND } from "~/server/services/channelLinkService";

export interface EmailInScope {
  workspaceId: string;
  /** Null or absent: the workspace's own address. */
  projectId?: string | null;
}

export interface EmailInAddressView {
  /** Null when this scope has no address yet. */
  address: {
    id: string;
    email: string;
    createdAt: Date;
    updatedAt: Date;
  } | null;
  /** Whether the caller may create, rotate or delete it. */
  canManage: boolean;
}

function newToken(): string {
  return generateEmailInToken((size) => randomBytes(size));
}

/** Resolve what the caller may do at this scope; throws when they may not even see it. */
async function resolveScopeAccess(
  db: PrismaClient,
  userId: string,
  scope: EmailInScope,
): Promise<{ canManage: boolean }> {
  if (scope.projectId) {
    const project = await db.project.findUnique({
      where: { id: scope.projectId },
      select: { workspaceId: true },
    });
    if (project?.workspaceId !== scope.workspaceId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
    }
    const access = await getProjectAccess(db, userId, scope.projectId);
    if (!isProjectInsider(access)) {
      throw await projectAccessDeniedError(
        db,
        userId,
        scope.projectId,
        "view this project",
        access,
      );
    }
    return { canManage: canEditProject(access) };
  }

  const membership = await getWorkspaceMembership(db, userId, scope.workspaceId);
  if (!membership) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You are not a member of this workspace.",
    });
  }
  return { canManage: membership.role === "owner" || membership.role === "admin" };
}

async function assertCanManage(db: PrismaClient, userId: string, scope: EmailInScope) {
  const { canManage } = await resolveScopeAccess(db, userId, scope);
  if (!canManage) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: scope.projectId
        ? "You need edit access to this project to change its email address."
        : "Only workspace owners and admins can change the workspace's email address.",
    });
  }
}

function findScopeLink(db: PrismaClient | Prisma.TransactionClient, scope: EmailInScope) {
  return db.channelLink.findFirst({
    where: {
      provider: EMAIL_IN_PROVIDER,
      direction: INBOUND,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? null,
    },
  });
}

function toView(
  link: { id: string; externalId: string; createdAt: Date; updatedAt: Date } | null,
  canManage: boolean,
): EmailInAddressView {
  return {
    address: link
      ? {
          id: link.id,
          email: formatEmailInAddress(link.externalId, emailInboundDomain()),
          createdAt: link.createdAt,
          updatedAt: link.updatedAt,
        }
      : null,
    canManage,
  };
}

/** The scope's address, if it has one, and whether the caller can manage it. */
export async function getEmailInAddress(
  db: PrismaClient,
  userId: string,
  scope: EmailInScope,
): Promise<EmailInAddressView> {
  const { canManage } = await resolveScopeAccess(db, userId, scope);
  return toView(await findScopeLink(db, scope), canManage);
}

/** Give the scope an address. Returns the existing one if it already has one. */
export async function createEmailInAddress(
  db: PrismaClient,
  userId: string,
  scope: EmailInScope,
): Promise<EmailInAddressView> {
  await assertCanManage(db, userId, scope);
  const project = scope.projectId
    ? await db.project.findUnique({ where: { id: scope.projectId }, select: { name: true } })
    : null;

  // At most one address per scope. A transaction-scoped advisory lock on the
  // scope serializes concurrent creates (two admins, two tabs), so the second
  // finds the first's address instead of minting another.
  const lockKey = `email-in:${scope.workspaceId}:${scope.projectId ?? ""}`;
  const link = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    const existing = await findScopeLink(tx, scope);
    if (existing) return existing;
    return tx.channelLink.create({
      data: {
        provider: EMAIL_IN_PROVIDER,
        externalId: newToken(),
        direction: INBOUND,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId ?? null,
        displayName: project ? `Email-in: ${project.name}` : "Email-in: workspace",
        createdById: userId,
      },
    });
  });
  return toView(link, true);
}

/**
 * Replace the scope's token. The old address stops working at once; mail
 * sent to it is dropped like mail to any unknown address.
 */
export async function rotateEmailInAddress(
  db: PrismaClient,
  userId: string,
  scope: EmailInScope,
): Promise<EmailInAddressView> {
  await assertCanManage(db, userId, scope);
  const existing = await findScopeLink(db, scope);
  if (!existing) {
    throw new TRPCError({ code: "NOT_FOUND", message: "There is no email address to rotate." });
  }
  const link = await db.channelLink.update({
    where: { id: existing.id },
    data: { externalId: newToken(), isActive: true },
  });
  return toView(link, true);
}

/** Delete the scope's address. Pages already filed from it stay. */
export async function deleteEmailInAddress(
  db: PrismaClient,
  userId: string,
  scope: EmailInScope,
): Promise<EmailInAddressView> {
  await assertCanManage(db, userId, scope);
  const existing = await findScopeLink(db, scope);
  if (existing) {
    await db.channelLink.delete({ where: { id: existing.id } });
  }
  return toView(null, true);
}
