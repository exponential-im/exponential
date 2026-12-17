/**
 * Grant operations — add, change, remove and list the people an item is shared
 * with (ADR-0092). One implementation for every shareable resource: a Page
 * (`KnowledgePageMember`) and a Meeting (`TranscriptionSessionMember`) each
 * supply a {@link GrantStore} over their own grant table, and the rules come
 * from the shared grant rules in `services/access/sharing`.
 *
 * Callers load the item, resolve the caller's access with the resource's own
 * resolver, and hand both here. Nothing in this file decides who may *view*
 * an item; it only enforces who may share it and how far.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

import {
  canChangeSharedGrant,
  canGrantSharedRole,
  canManageSharedAccess,
  canShareShared,
  filterWorkspaceMembers,
  getWorkspaceRoles,
  isGrantRole,
  type GrantRole,
  type SharedAccess,
} from "~/server/services/access";

/** Most people one share call may add. */
export const GRANT_BATCH_LIMIT = 50;

export interface GrantRow {
  userId: string;
  role: string;
  invitedById: string | null;
}

export interface GrantRowWithUser extends GrantRow {
  user: { id: string; name: string | null; image: string | null; email: string | null };
}

/**
 * One resource's grant table. Writes return Prisma promises so the service
 * can run them in one transaction.
 */
export interface GrantStore {
  /** The grants `userIds` hold on the item. */
  find(db: PrismaClient, itemId: string, userIds: string[]): Promise<GrantRow[]>;
  /** Every grant on the item, oldest first, with the holder. */
  listWithUsers(db: PrismaClient, itemId: string): Promise<GrantRowWithUser[]>;
  create(
    db: PrismaClient,
    itemId: string,
    rows: { userId: string; role: GrantRole; invitedById: string }[],
  ): Prisma.PrismaPromise<unknown>;
  setRole(
    db: PrismaClient,
    itemId: string,
    userIds: string[],
    role: GrantRole,
  ): Prisma.PrismaPromise<unknown>;
  remove(db: PrismaClient, itemId: string, userId: string): Prisma.PrismaPromise<unknown>;
}

/** The item being shared, reduced to what the grant operations read. */
export interface SharedItem {
  id: string;
  /** Null when the item has no owner. */
  ownerId: string | null;
  workspaceId: string;
  /** What the item is called in messages: "page", "meeting". */
  noun: string;
}

interface GrantContext {
  db: PrismaClient;
  store: GrantStore;
  item: SharedItem;
  /** The caller's access, from the resource's resolver. */
  access: SharedAccess;
  callerId: string;
}

/** Refuse unless the caller may share the item (anyone who can edit it). */
export function assertCanShare(access: SharedAccess, noun: string): void {
  if (!canShareShared(access)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `You need edit access to share this ${noun}`,
    });
  }
}

/** Refuse unless the caller may restrict the item (its owner). */
export function assertCanManageSharing(access: SharedAccess, noun: string): void {
  if (!canManageSharedAccess(access)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `Only the ${noun}'s owner can change who it's shared with`,
    });
  }
}

/** Refuse unless the caller may give every one of `userIds` `role`. */
async function assertMayGrantRole(
  { db, item, access }: GrantContext,
  userIds: string[],
  role: GrantRole,
): Promise<void> {
  if (canManageSharedAccess(access)) return;
  const roles = await getWorkspaceRoles(db, item.workspaceId, userIds);
  if (userIds.some((id) => !canGrantSharedRole(access, role, roles.get(id) ?? null))) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `Only the ${item.noun}'s owner can make someone with the workspace Viewer role an editor`,
    });
  }
}

/**
 * Refuse unless the caller may change or remove `granteeId`'s grant.
 * NOT_FOUND when the person holds no grant.
 */
async function assertMayChangeGrant(ctx: GrantContext, granteeId: string): Promise<void> {
  const [grant] = await ctx.store.find(ctx.db, ctx.item.id, [granteeId]);
  if (!grant) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Not shared with this person" });
  }
  if (!canChangeSharedGrant(ctx.access, ctx.callerId, grant)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `You can only change people you added — ask the ${ctx.item.noun}'s owner`,
    });
  }
}

/**
 * The people a share call may name: de-duplicated, without the owner (who
 * always has access) and without the caller — a self-grant would outlive the
 * route that let them share. Everyone must belong to the item's workspace;
 * there are no outside guests.
 */
export async function resolveGrantees(
  db: PrismaClient,
  item: Pick<SharedItem, "ownerId" | "workspaceId">,
  callerId: string,
  userIds: string[],
): Promise<string[]> {
  const ids = [...new Set(userIds)].filter((id) => id !== item.ownerId && id !== callerId);
  if (ids.length === 0) return ids;
  const members = await filterWorkspaceMembers(db, item.workspaceId, ids);
  if (ids.some((id) => !members.has(id))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "You can only invite members of this workspace",
    });
  }
  return ids;
}

/**
 * Grant workspace members access, in any mode: on a restricted item the grant
 * is the only way in; elsewhere it adds to what placement already allows.
 * Sharing again with someone updates their role, but only on grants the
 * caller may change. `added` is the people new to the item — the ones to
 * notify.
 */
export async function shareWith(
  ctx: GrantContext,
  input: { userIds: string[]; role: GrantRole },
): Promise<{ added: string[]; updated: number; unchanged: number }> {
  const { db, store, item, access, callerId } = ctx;
  assertCanShare(access, item.noun);

  const userIds = await resolveGrantees(db, item, callerId, input.userIds);
  if (userIds.length === 0) return { added: [], updated: 0, unchanged: 0 };
  await assertMayGrantRole(ctx, userIds, input.role);

  const existing = await store.find(db, item.id, userIds);
  const already = new Set(existing.map((e) => e.userId));
  const added = userIds.filter((id) => !already.has(id));
  // The owner may change any grant; anyone else only their own. The rest
  // stay as they are.
  const changeable = existing
    .filter((e) => canChangeSharedGrant(access, callerId, e))
    .map((e) => e.userId);

  await db.$transaction([
    ...(added.length
      ? [
          store.create(
            db,
            item.id,
            added.map((userId) => ({ userId, role: input.role, invitedById: callerId })),
          ),
        ]
      : []),
    ...(changeable.length ? [store.setRole(db, item.id, changeable, input.role)] : []),
  ]);

  return {
    added,
    updated: changeable.length,
    unchanged: already.size - changeable.length,
  };
}

/**
 * Change a grant holder's role. The owner may change anyone's; another editor
 * only the grants they added, and never to editor for a workspace Viewer.
 */
export async function changeGrantRole(
  ctx: GrantContext,
  input: { userId: string; role: GrantRole },
): Promise<void> {
  assertCanShare(ctx.access, ctx.item.noun);
  await assertMayChangeGrant(ctx, input.userId);
  await assertMayGrantRole(ctx, [input.userId], input.role);
  await ctx.store.setRole(ctx.db, ctx.item.id, [input.userId], input.role);
}

/**
 * Remove a grant. Takes effect at once, and removing someone who holds no
 * grant is a no-op. The owner may remove anyone; another editor only the
 * people they added.
 */
export async function removeGrant(ctx: GrantContext, input: { userId: string }): Promise<void> {
  assertCanShare(ctx.access, ctx.item.noun);
  const [grant] = await ctx.store.find(ctx.db, ctx.item.id, [input.userId]);
  if (!grant) return;
  await assertMayChangeGrant(ctx, input.userId);
  await ctx.store.remove(ctx.db, ctx.item.id, input.userId);
}

/** One row of the Share list's "Shared with". */
export interface Grantee {
  id: string;
  name: string | null;
  image: string | null;
  /** Only to people who can share; everyone else sees names. */
  email: string | null;
  role: GrantRole;
  /** False once they have left the workspace: the grant gives no access. */
  isWorkspaceMember: boolean;
  /** Whether the caller may change or remove this row. */
  canChange: boolean;
}

/**
 * The people an item is shared with, as the Share list shows them. Pass
 * `namesVisible: false` for a viewer who must not get a directory of the
 * workspace from the item (someone outside it who is not the owner).
 */
export async function listGrantees(
  ctx: GrantContext,
  { namesVisible }: { namesVisible: boolean },
): Promise<Grantee[]> {
  if (!namesVisible) return [];
  const { db, store, item, access, callerId } = ctx;
  const grants = await store.listWithUsers(db, item.id);
  const stillMembers = await filterWorkspaceMembers(
    db,
    item.workspaceId,
    grants.map((g) => g.user.id),
  );
  const canShare = canShareShared(access);
  return grants.map((g) => ({
    id: g.user.id,
    name: g.user.name,
    image: g.user.image,
    email: canShare ? g.user.email : null,
    role: isGrantRole(g.role) ? g.role : "viewer",
    isWorkspaceMember: stillMembers.has(g.user.id),
    canChange: canChangeSharedGrant(access, callerId, g),
  }));
}

const GRANT_USER_SELECT = {
  role: true,
  invitedById: true,
  userId: true,
  user: { select: { id: true, name: true, image: true, email: true } },
} as const;

/** Page grants (`KnowledgePageMember`). */
export const pageGrantStore: GrantStore = {
  find: (db, pageId, userIds) =>
    db.knowledgePageMember.findMany({
      where: { pageId, userId: { in: userIds } },
      select: { userId: true, role: true, invitedById: true },
    }),
  listWithUsers: (db, pageId) =>
    db.knowledgePageMember.findMany({
      where: { pageId },
      orderBy: { createdAt: "asc" },
      select: GRANT_USER_SELECT,
    }),
  create: (db, pageId, rows) =>
    db.knowledgePageMember.createMany({
      data: rows.map((row) => ({ pageId, ...row })),
      skipDuplicates: true,
    }),
  setRole: (db, pageId, userIds, role) =>
    db.knowledgePageMember.updateMany({
      where: { pageId, userId: { in: userIds } },
      data: { role },
    }),
  remove: (db, pageId, userId) =>
    db.knowledgePageMember.deleteMany({ where: { pageId, userId } }),
};

/** Meeting grants (`TranscriptionSessionMember`). */
export const meetingGrantStore: GrantStore = {
  find: (db, transcriptionSessionId, userIds) =>
    db.transcriptionSessionMember.findMany({
      where: { transcriptionSessionId, userId: { in: userIds } },
      select: { userId: true, role: true, invitedById: true },
    }),
  listWithUsers: (db, transcriptionSessionId) =>
    db.transcriptionSessionMember.findMany({
      where: { transcriptionSessionId },
      orderBy: { createdAt: "asc" },
      select: GRANT_USER_SELECT,
    }),
  create: (db, transcriptionSessionId, rows) =>
    db.transcriptionSessionMember.createMany({
      data: rows.map((row) => ({ transcriptionSessionId, ...row })),
      skipDuplicates: true,
    }),
  setRole: (db, transcriptionSessionId, userIds, role) =>
    db.transcriptionSessionMember.updateMany({
      where: { transcriptionSessionId, userId: { in: userIds } },
      data: { role },
    }),
  remove: (db, transcriptionSessionId, userId) =>
    db.transcriptionSessionMember.deleteMany({
      where: { transcriptionSessionId, userId },
    }),
};
