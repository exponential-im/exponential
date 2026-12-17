/**
 * Everyone who can view a shared item — the inverse of the per-user resolvers
 * (ADR-0092). One implementation for Pages and Meetings: it loads every
 * membership row that could admit someone in a handful of batch queries, then
 * runs each candidate through the same decision functions the per-user
 * resolvers use (`hasProjectAccess`, `canViewShared`), so the listing and the
 * resolver cannot disagree on the rules — only on data loading, which each
 * resource's parity test covers.
 */

import type { PrismaClient } from "@prisma/client";
import type { WorkspaceRole } from "../types";
import { hasProjectAccess } from "../resolvers/projectResolver";
import { filterWorkspaceMembers } from "../resolvers/workspaceResolver";
import { canViewShared, isGrantRole, type GrantRole } from "./grantRules";

/** One person who can view a shared item. */
export interface SharedViewer {
  userId: string;
  /**
   * True when their only route in is the workspace owner/admin escape hatch on
   * a restricted project — the share popover calls this out, because people
   * expect "restricted" to mean "members only".
   */
  viaAdminEscapeHatch: boolean;
}

/** The item, reduced to what decides its audience. */
export interface SharedItemForViewers {
  /** Null when the item has no owner (an orphaned device recording). */
  ownerId: string | null;
  projectId: string | null;
  /** Null for a personal item, which has no workspace audience and no grants. */
  workspaceId: string | null;
  isInviteOnly: boolean;
  /** The item's grant rows, whatever their holders' current membership. */
  grants: { userId: string; role: string }[];
  /**
   * People placement admits to view regardless of project or workspace — a
   * Meeting's linked Participants. Ignored while restricted.
   */
  attendeeIds?: string[];
}

/**
 * Returns `isPublicProject: true` with no viewers for an item in a public
 * project: every signed-in user can view it, so there is no list to show.
 */
export async function listSharedViewers(
  db: PrismaClient,
  item: SharedItemForViewers,
): Promise<{ isPublicProject: boolean; viewers: SharedViewer[] }> {
  // A grant counts only while its holder belongs to the item's workspace —
  // the same membership test the per-user resolvers run.
  const grantMembers = item.workspaceId
    ? await filterWorkspaceMembers(
        db,
        item.workspaceId,
        item.grants.map((g) => g.userId),
      )
    : new Set<string>();
  const grantRoles = new Map<string, GrantRole>();
  for (const { userId, role } of item.grants) {
    if (grantMembers.has(userId) && isGrantRole(role)) grantRoles.set(userId, role);
  }

  if (item.isInviteOnly) {
    // Restricted: the owner and the grant holders, nobody else.
    const ids = new Set<string>(grantRoles.keys());
    if (item.ownerId) ids.add(item.ownerId);
    return {
      isPublicProject: false,
      viewers: [...ids].map((userId) => ({ userId, viaAdminEscapeHatch: false })),
    };
  }

  const project = item.projectId
    ? await db.project.findUnique({
        where: { id: item.projectId },
        select: {
          createdById: true,
          teamId: true,
          workspaceId: true,
          isPublic: true,
          isRestricted: true,
        },
      })
    : null;
  if (project?.isPublic) return { isPublicProject: true, viewers: [] };

  // Project-access workspace is the project's own (as in getProjectAccess);
  // a project-less item uses its own workspace.
  const workspaceId = item.projectId ? project?.workspaceId : item.workspaceId;

  const [workspaceUsers, workspaceTeamUsers, projectMembers, projectTeamUsers] =
    await Promise.all([
      workspaceId
        ? db.workspaceUser.findMany({
            where: { workspaceId },
            select: { userId: true, role: true },
          })
        : [],
      workspaceId
        ? db.teamUser.findMany({
            where: { team: { workspaceId } },
            select: { userId: true },
          })
        : [],
      item.projectId
        ? db.projectMember.findMany({
            where: { projectId: item.projectId },
            select: { userId: true },
          })
        : [],
      project?.teamId
        ? db.teamUser.findMany({
            where: { teamId: project.teamId },
            select: { userId: true },
          })
        : [],
    ]);

  // Workspace role per user: a direct WorkspaceUser row wins; otherwise a team
  // linked to the workspace grants "member" (getWorkspaceMembership's fallback).
  const workspaceRoles = new Map<string, WorkspaceRole>();
  for (const { userId } of workspaceTeamUsers) {
    workspaceRoles.set(userId, "member");
  }
  for (const { userId, role } of workspaceUsers) {
    workspaceRoles.set(userId, role as WorkspaceRole);
  }
  const projectMemberIds = new Set(projectMembers.map((m) => m.userId));
  const projectTeamIds = new Set(projectTeamUsers.map((m) => m.userId));
  const attendeeIds = new Set(item.attendeeIds ?? []);

  const candidates = new Set<string>([
    ...workspaceRoles.keys(),
    ...projectMemberIds,
    ...projectTeamIds,
    ...grantRoles.keys(),
    ...attendeeIds,
  ]);
  if (item.ownerId) candidates.add(item.ownerId);
  if (project) candidates.add(project.createdById);

  const viewers: SharedViewer[] = [];
  for (const userId of candidates) {
    const workspaceRole = workspaceRoles.get(userId) ?? null;
    const projectAccess = item.projectId
      ? {
          isCreator: project?.createdById === userId,
          isMember: projectMemberIds.has(userId),
          isTeamMember: projectTeamIds.has(userId),
          isWorkspaceMember: workspaceRole !== null,
          isPublic: false,
          isRestricted: project?.isRestricted ?? false,
          workspaceRole: workspaceRole ?? undefined,
        }
      : null;
    const isOwner = item.ownerId === userId;
    const isAttendee = attendeeIds.has(userId);
    const inviteRole = grantRoles.get(userId) ?? null;
    const canView = canViewShared({
      isOwner,
      isInviteOnly: false,
      inviteRole,
      inheritedView:
        isAttendee ||
        (projectAccess ? hasProjectAccess(projectAccess) : workspaceRole !== null),
      // View-only question; edit rights don't affect who is in the audience.
      inheritedEdit: false,
    });
    if (!canView) continue;
    viewers.push({
      userId,
      viaAdminEscapeHatch:
        !!projectAccess?.isRestricted &&
        !isOwner &&
        !isAttendee &&
        inviteRole === null &&
        !projectAccess.isCreator &&
        !projectAccess.isMember,
    });
  }

  return { isPublicProject: false, viewers };
}
