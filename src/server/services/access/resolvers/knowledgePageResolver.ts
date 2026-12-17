/**
 * KnowledgePage (Page) Access Resolver
 *
 * Single source of truth for Page visibility (ADR-0033), which deliberately
 * mirrors Meeting visibility (see {@link ./transcriptionResolver}) minus the
 * participant concept — a Page has no attendees. A user can view a Page when
 * any of these hold:
 * - They created it (page owner).
 * - It is assigned to a project they can access (project access is
 *   authoritative — a workspace member without project access is denied,
 *   restricted-project allowlist included).
 * - It has no project and they are a member of its workspace (any role may
 *   view; edit requires a non-viewer role).
 *
 * - They hold a **grant** on it (`KnowledgePageMember`, ADR-0080) and still
 *   belong to its workspace. A grant adds to whatever placement allows, in
 *   every mode; with both, the higher level wins. Role "editor" may edit;
 *   "viewer" may only view.
 *
 * A **restricted** (invite-only) Page (ADR-0069) drops the placement paths: it
 * is visible to its owner and its grantees who still belong to its workspace —
 * nobody else, workspace owners/admins included. Project placement grants
 * nothing. Anyone who can edit a page may share it
 * ({@link canShareKnowledgePage}); only the owner restricts it
 * ({@link canManageKnowledgePageAccess}).
 *
 * The grant and restriction rules are not this file's: they are the shared
 * grant rules ({@link ../sharing/grantRules}, ADR-0092), which a Meeting uses
 * too. This resolver only says what a Page's placement allows.
 *
 * A **Row** of a Database (ADR-0078 §4, `databaseId` set) has no access of
 * its own: every question about it is answered for the page that holds its
 * database, by the same rules. Rows copy their holding page's placement, but
 * that copy is never consulted here — only the holding page is.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import type { WorkspaceRole } from "../types";
import {
  getProjectAccess,
  hasProjectAccess,
  canEditProject,
  buildProjectAccessWhere,
} from "./projectResolver";
import {
  getWorkspaceMembership,
  buildWorkspaceAccessWhere,
} from "./workspaceResolver";
import {
  canChangeSharedGrant,
  canEditShared,
  canGrantSharedRole,
  canManageSharedAccess,
  canShareShared,
  canViewShared,
  isGrantRole,
  type GrantRole,
  type SharedAccess,
} from "../sharing/grantRules";
import { listSharedViewers, type SharedViewer } from "../sharing/listViewers";

/** A grantee's role on a Page (ADR-0069, ADR-0080) — the shared {@link GrantRole}. */
export type KnowledgePageInviteRole = GrantRole;

export const isKnowledgePageInviteRole = isGrantRole;

export interface KnowledgePageAccessInfo {
  isOwner: boolean;
  /** Restricted (invite-only) page: only the owner and grantees get in (ADR-0069). */
  isInviteOnly: boolean;
  /**
   * The caller's grant role on the page, in any mode (ADR-0080) — null when
   * they hold no grant or no longer belong to the page's workspace.
   */
  inviteRole: KnowledgePageInviteRole | null;
  /** Whether the page is assigned to a project. */
  hasProject: boolean;
  hasProjectAccess: boolean;
  canEditProject: boolean;
  /** Workspace role for project-less pages; null when not a member. */
  workspaceRole: WorkspaceRole | null;
}

/** The page fields the resolver reads. `databaseId` marks a Row (ADR-0078). */
export interface KnowledgePageForAccess {
  id: string;
  createdById: string;
  projectId: string | null;
  workspaceId: string;
  isInviteOnly: boolean;
  databaseId?: string | null;
}

const HOLDING_PAGE_SELECT = {
  id: true,
  createdById: true,
  projectId: true,
  workspaceId: true,
  isInviteOnly: true,
} as const;

/** The page that holds a Row's database, or null when the database is gone. */
async function loadHoldingPage(
  db: PrismaClient,
  databaseId: string,
): Promise<KnowledgePageForAccess | null> {
  const database = await db.pageDatabase.findUnique({
    where: { id: databaseId },
    select: { page: { select: HOLDING_PAGE_SELECT } },
  });
  return database?.page ?? null;
}

/** Access info that admits nobody — a Row whose database no longer exists. */
const NO_ACCESS: KnowledgePageAccessInfo = {
  isOwner: false,
  isInviteOnly: false,
  inviteRole: null,
  hasProject: false,
  hasProjectAccess: false,
  canEditProject: false,
  workspaceRole: null,
};

export async function getKnowledgePageAccess(
  db: PrismaClient,
  userId: string,
  page: KnowledgePageForAccess,
): Promise<KnowledgePageAccessInfo> {
  if (page.databaseId) {
    // A Row answers for its holding page, whose own `databaseId` is always
    // null (a row page cannot hold a database), so this recurses once.
    const holder = await loadHoldingPage(db, page.databaseId);
    return holder ? getKnowledgePageAccess(db, userId, holder) : NO_ACCESS;
  }
  const isOwner = page.createdById === userId;

  // The grant counts in every mode, but only while the grantee still belongs
  // to the page's workspace (the row outlives membership; ADR-0069).
  const [invite, membership, projectAccess] = await Promise.all([
    db.knowledgePageMember.findUnique({
      where: { pageId_userId: { pageId: page.id, userId } },
      select: { role: true },
    }),
    getWorkspaceMembership(db, userId, page.workspaceId),
    page.projectId && !page.isInviteOnly
      ? getProjectAccess(db, userId, page.projectId)
      : Promise.resolve(null),
  ]);
  const inviteRole =
    invite && membership && isKnowledgePageInviteRole(invite.role)
      ? invite.role
      : null;

  if (page.isInviteOnly) {
    // Restricted: project and workspace paths don't apply — only the grant.
    return {
      isOwner,
      isInviteOnly: true,
      inviteRole,
      hasProject: !!page.projectId,
      hasProjectAccess: false,
      canEditProject: false,
      workspaceRole: null,
    };
  }

  // Workspace role decides only project-less pages; a project page's
  // workspace route runs through the project resolver.
  const workspaceRole: WorkspaceRole | null = page.projectId
    ? null
    : (membership?.role ?? null);

  return {
    isOwner,
    isInviteOnly: false,
    inviteRole,
    hasProject: !!page.projectId,
    hasProjectAccess: projectAccess ? hasProjectAccess(projectAccess) : false,
    canEditProject: projectAccess ? canEditProject(projectAccess) : false,
    workspaceRole,
  };
}

/**
 * A page's access in the shape the shared grant rules read (ADR-0092): the
 * two placement answers, plus ownership, restriction and the grant.
 */
export function knowledgePageSharedAccess(access: KnowledgePageAccessInfo): SharedAccess {
  return {
    isOwner: access.isOwner,
    isInviteOnly: access.isInviteOnly,
    inviteRole: access.inviteRole,
    inheritedView: inheritedView(access),
    inheritedEdit: inheritedEdit(access),
  };
}

/** Check if user can view this page. */
export function canViewKnowledgePage(access: KnowledgePageAccessInfo): boolean {
  return canViewShared(knowledgePageSharedAccess(access));
}

/** Check if user can edit this page. */
export function canEditKnowledgePage(access: KnowledgePageAccessInfo): boolean {
  return canEditShared(knowledgePageSharedAccess(access));
}

/** View through placement alone: the page's project, or its workspace. */
function inheritedView(access: KnowledgePageAccessInfo): boolean {
  // Project access is authoritative for project-assigned pages.
  if (access.hasProject) return access.hasProjectAccess;
  // Project-less pages: any workspace member (any role) may view.
  return access.workspaceRole !== null;
}

/** Edit through placement alone. */
function inheritedEdit(access: KnowledgePageAccessInfo): boolean {
  if (access.hasProject) return access.canEditProject;
  // Project-less pages: workspace members may edit, except viewers
  // (viewer is a read-only role).
  return access.workspaceRole !== null && access.workspaceRole !== "viewer";
}

/**
 * Who may add people to a page (ADR-0080): anyone who can edit it. How far
 * they may go is {@link canGrantKnowledgePageRole} and
 * {@link canChangeKnowledgePageGrant}.
 */
export function canShareKnowledgePage(access: KnowledgePageAccessInfo): boolean {
  return canShareShared(knowledgePageSharedAccess(access));
}

/**
 * May the caller give a person `role` on the page (ADR-0080)? A sharer may
 * grant at or below their own level, except that only the owner may make
 * someone whose workspace role is Viewer (a read-only role) a page editor —
 * otherwise any editor could undo the workspace's choice.
 * `granteeWorkspaceRole` is the grantee's role in the page's workspace
 * ({@link getWorkspaceRoles}), null when not a member.
 */
export function canGrantKnowledgePageRole(
  access: KnowledgePageAccessInfo,
  role: KnowledgePageInviteRole,
  granteeWorkspaceRole: WorkspaceRole | null,
): boolean {
  return canGrantSharedRole(knowledgePageSharedAccess(access), role, granteeWorkspaceRole);
}

/**
 * May the caller change or remove an existing grant (ADR-0080)? The owner may
 * change any; another sharer only the grants they added, so one editor can't
 * silently undo another's sharing.
 */
export function canChangeKnowledgePageGrant(
  access: KnowledgePageAccessInfo,
  callerId: string,
  grant: { invitedById: string | null },
): boolean {
  return canChangeSharedGrant(knowledgePageSharedAccess(access), callerId, grant);
}

/**
 * Who may restrict a page (turn invite-only on or off), publish a restricted
 * page to the web, and change grants someone else added (ADR-0069, ADR-0080).
 * The owner alone, so an editor can never widen a page beyond the owner's
 * choice or undo another person's sharing.
 */
export function canManageKnowledgePageAccess(
  access: KnowledgePageAccessInfo,
): boolean {
  return canManageSharedAccess(access);
}

/**
 * Prisma WHERE clause for pages a user can access.
 *
 * Use for every bulk read over Pages (list, search, embedding sweeps) so all
 * surfaces show the same set. Mirrors `getKnowledgePageAccess` exactly.
 */
export function buildKnowledgePageAccessWhere(
  userId: string,
): Prisma.KnowledgePageWhereInput {
  const own = ownPageAccessWhere(userId);
  return {
    OR: [
      // An ordinary page: its own placement decides.
      { AND: [{ databaseId: null }, own] },
      // A Row (ADR-0078 §4): the page holding its database decides, never
      // the row's copied placement.
      { AND: [{ databaseId: { not: null } }, { database: { page: own } }] },
    ],
  };
}

/** The access clause for a page judged on its own placement (not a Row). */
function ownPageAccessWhere(userId: string): Prisma.KnowledgePageWhereInput {
  return {
    OR: [
      // Page owner
      { createdById: userId },
      // Grantees still in the page's workspace, in every mode — on a
      // restricted page this is the only way in besides ownership (ADR-0080)
      {
        AND: [
          { members: { some: { userId } } },
          { workspace: buildWorkspaceAccessWhere(userId) },
        ],
      },
      {
        AND: [
          { isInviteOnly: false },
          {
            OR: [
              // Project-assigned pages: project access is authoritative
              { project: buildProjectAccessWhere(userId) },
              // Project-less pages: workspace membership (direct or via team)
              {
                AND: [
                  { projectId: null },
                  { workspace: buildWorkspaceAccessWhere(userId) },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

/** One person who can view a Page, as {@link listKnowledgePageViewers} finds them. */
export type KnowledgePageViewer = SharedViewer;

/**
 * Everyone who can view a Page — the inverse of {@link getKnowledgePageAccess}.
 * A Row answers for its holding page; the listing itself is the shared
 * {@link listSharedViewers} (ADR-0092), which runs each candidate through the
 * same decision functions the per-user resolver uses.
 *
 * Returns `isPublicProject: true` with no viewers for a page in a public
 * project: every signed-in user can view it, so there is no list to show.
 */
export async function listKnowledgePageViewers(
  db: PrismaClient,
  page: KnowledgePageForAccess,
): Promise<{ isPublicProject: boolean; viewers: KnowledgePageViewer[] }> {
  if (page.databaseId) {
    const holder = await loadHoldingPage(db, page.databaseId);
    return holder
      ? listKnowledgePageViewers(db, holder)
      : { isPublicProject: false, viewers: [] };
  }
  const grants = await db.knowledgePageMember.findMany({
    where: { pageId: page.id },
    select: { userId: true, role: true },
  });
  return listSharedViewers(db, {
    ownerId: page.createdById,
    projectId: page.projectId,
    workspaceId: page.workspaceId,
    isInviteOnly: page.isInviteOnly,
    grants,
  });
}
