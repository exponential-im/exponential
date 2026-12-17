/**
 * Transcription (Meeting) Access Resolver
 *
 * Single source of truth for Meeting visibility (see CONTEXT.md "Meeting
 * visibility"). A user can view a Meeting when any of these hold:
 * - They created it (session owner).
 * - They hold a **Meeting grant** on it (`TranscriptionSessionMember`,
 *   ADR-0092) and still belong to its workspace. Role "editor" may edit;
 *   "viewer" may only view. A grant counts in every mode.
 * - **Placement** admits them — unless the Meeting is restricted:
 *   - They are a linked Participant on it — attendance trumps project
 *     restriction: someone who was in the room may view the Meeting even when
 *     it sits in a restricted project they can't otherwise access. View only;
 *     attendance never grants edit.
 *   - It is assigned to a project they can access (project access is
 *     authoritative — a workspace member without project access is denied).
 *   - It has no project and they are a member of its workspace (any role may
 *     view; edit requires a non-viewer role).
 *
 * A **restricted** Meeting (`isInviteOnly`, ADR-0092) drops every placement
 * path, attendance included: it is visible to its owner and its grant holders
 * and nobody else, workspace owners and admins included.
 *
 * The grant and restriction rules are the shared grant rules
 * ({@link ../sharing/grantRules}), which a Page uses too. This resolver only
 * says what a Meeting's placement allows.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import type { WorkspaceRole } from "../types";
import {
  getProjectAccess,
  hasProjectAccess,
  canEditProject,
  buildProjectAccessWhere,
  buildProjectEditWhere,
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

/** The Meeting fields the resolver reads. */
export interface TranscriptionForAccess {
  id: string;
  userId: string | null;
  projectId: string | null;
  workspaceId: string | null;
  isInviteOnly: boolean;
}

/** Prisma `select` for exactly {@link TranscriptionForAccess}. */
export const TRANSCRIPTION_ACCESS_SELECT = {
  id: true,
  userId: true,
  projectId: true,
  workspaceId: true,
  isInviteOnly: true,
} satisfies Prisma.TranscriptionSessionSelect;

export interface TranscriptionAccessInfo {
  isOwner: boolean;
  /** Restricted meeting: only the owner and grant holders get in (ADR-0092). */
  isInviteOnly: boolean;
  /**
   * The caller's grant role on the meeting, in any mode — null when they hold
   * no grant or no longer belong to the meeting's workspace.
   */
  inviteRole: GrantRole | null;
  isParticipant: boolean;
  /** Whether the session is assigned to a project. */
  hasProject: boolean;
  hasProjectAccess: boolean;
  canEditProject: boolean;
  /** Workspace role for project-less sessions; null when not a member. */
  workspaceRole: WorkspaceRole | null;
  /**
   * Whether the user belongs to the meeting's workspace, in every mode. A
   * fact about the person, not a way in: `workspaceRole` is what grants
   * access, and it is null for a restricted or project meeting.
   */
  isWorkspaceMember: boolean;
}

export async function getTranscriptionAccess(
  db: PrismaClient,
  userId: string,
  session: TranscriptionForAccess,
): Promise<TranscriptionAccessInfo> {
  const isOwner = !!session.userId && session.userId === userId;
  const placementApplies = !session.isInviteOnly;

  // Independent reads — run in parallel. The grant counts in every mode, but
  // only while its holder belongs to the meeting's workspace. Placement
  // (attendance, project, workspace) is skipped for a restricted meeting.
  const [grant, membership, participant, projectAccess] = await Promise.all([
    db.transcriptionSessionMember.findUnique({
      where: {
        transcriptionSessionId_userId: {
          transcriptionSessionId: session.id,
          userId,
        },
      },
      select: { role: true },
    }),
    session.workspaceId
      ? getWorkspaceMembership(db, userId, session.workspaceId)
      : null,
    placementApplies
      ? db.transcriptionSessionParticipant.findFirst({
          where: { transcriptionSessionId: session.id, userId },
          select: { id: true },
        })
      : null,
    placementApplies && session.projectId
      ? getProjectAccess(db, userId, session.projectId)
      : null,
  ]);
  const inviteRole =
    grant && membership && isGrantRole(grant.role) ? grant.role : null;

  if (session.isInviteOnly) {
    return {
      isOwner,
      isInviteOnly: true,
      inviteRole,
      isParticipant: false,
      hasProject: !!session.projectId,
      hasProjectAccess: false,
      canEditProject: false,
      workspaceRole: null,
      isWorkspaceMember: !!membership,
    };
  }

  // Workspace role decides only project-less sessions; a project session's
  // workspace route runs through the project resolver.
  const workspaceRole: WorkspaceRole | null = session.projectId
    ? null
    : (membership?.role ?? null);

  return {
    isOwner,
    isInviteOnly: false,
    inviteRole,
    isParticipant: !!participant,
    hasProject: !!session.projectId,
    hasProjectAccess: projectAccess ? hasProjectAccess(projectAccess) : false,
    canEditProject: projectAccess ? canEditProject(projectAccess) : false,
    workspaceRole,
    isWorkspaceMember: !!membership,
  };
}

/**
 * A meeting's access in the shape the shared grant rules read (ADR-0092):
 * the two placement answers, plus ownership, restriction and the grant.
 */
export function transcriptionSharedAccess(access: TranscriptionAccessInfo): SharedAccess {
  return {
    isOwner: access.isOwner,
    isInviteOnly: access.isInviteOnly,
    inviteRole: access.inviteRole,
    inheritedView: inheritedView(access),
    inheritedEdit: inheritedEdit(access),
  };
}

/** View through placement alone: attendance, the project, or the workspace. */
function inheritedView(access: TranscriptionAccessInfo): boolean {
  // Attendance trumps project restriction — view only.
  if (access.isParticipant) return true;
  // Project access is authoritative for project-assigned sessions.
  if (access.hasProject) return access.hasProjectAccess;
  // Project-less sessions: any workspace member (any role) may view.
  return access.workspaceRole !== null;
}

/** Edit through placement alone. Attendance never grants edit. */
function inheritedEdit(access: TranscriptionAccessInfo): boolean {
  if (access.hasProject) return access.canEditProject;
  // Project-less sessions: workspace members may edit, except viewers
  // (viewer is a read-only role).
  return access.workspaceRole !== null && access.workspaceRole !== "viewer";
}

/** Check if user can view this transcription session. */
export function canViewTranscription(access: TranscriptionAccessInfo): boolean {
  return canViewShared(transcriptionSharedAccess(access));
}

/** Check if user can edit this transcription session. */
export function canEditTranscription(access: TranscriptionAccessInfo): boolean {
  return canEditShared(transcriptionSharedAccess(access));
}

/** Who may add people to a meeting (ADR-0092): anyone who can edit it. */
export function canShareTranscription(access: TranscriptionAccessInfo): boolean {
  return canShareShared(transcriptionSharedAccess(access));
}

/** May the caller give a person `role` on the meeting? See the grant rules. */
export function canGrantTranscriptionRole(
  access: TranscriptionAccessInfo,
  role: GrantRole,
  granteeWorkspaceRole: WorkspaceRole | null,
): boolean {
  return canGrantSharedRole(transcriptionSharedAccess(access), role, granteeWorkspaceRole);
}

/** May the caller change or remove an existing meeting grant? */
export function canChangeTranscriptionGrant(
  access: TranscriptionAccessInfo,
  callerId: string,
  grant: { invitedById: string | null },
): boolean {
  return canChangeSharedGrant(transcriptionSharedAccess(access), callerId, grant);
}

/**
 * Who may restrict a meeting and change grants someone else added: the owner
 * alone (ADR-0092).
 */
export function canManageTranscriptionAccess(
  access: TranscriptionAccessInfo,
): boolean {
  return canManageSharedAccess(access);
}

/**
 * Load a Meeting and require that the user may view or edit it. Throws
 * NOT_FOUND when it does not exist and FORBIDDEN when the resolver refuses.
 * Returns the access columns so the caller can check placement (workspace,
 * project) without a second read.
 *
 * Use on every write that attaches something to a Meeting by id (a
 * screenshot, an Action link, re-embedding): the caller's standing in the
 * workspace says nothing about a restricted Meeting.
 */
export async function assertTranscriptionAccess(
  db: PrismaClient,
  userId: string,
  transcriptionSessionId: string,
  permission: "view" | "edit",
): Promise<TranscriptionForAccess> {
  const session = await db.transcriptionSession.findUnique({
    where: { id: transcriptionSessionId },
    select: TRANSCRIPTION_ACCESS_SELECT,
  });
  if (!session) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Transcription session not found",
    });
  }
  const access = await getTranscriptionAccess(db, userId, session);
  const allowed =
    permission === "view"
      ? canViewTranscription(access)
      : canEditTranscription(access);
  if (!allowed) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        permission === "view"
          ? "You don't have access to this meeting"
          : "You don't have permission to change this meeting",
    });
  }
  return session;
}

/**
 * Null the Meeting on every row whose Meeting the user cannot view.
 *
 * A row that points back at a Meeting (an Action created from it) is often
 * visible to more people than the Meeting is. Run the rows through this
 * before returning them, or before copying the Meeting's title anywhere, so
 * the back-link never shows a restricted Meeting's title. One query for the
 * whole list, through {@link buildTranscriptionAccessWhere}.
 */
export async function hideUnviewableMeetings<
  T extends { transcriptionSession?: { id: string } | null },
>(db: PrismaClient, userId: string, rows: T[]): Promise<T[]> {
  const meetingIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.transcriptionSession ? [row.transcriptionSession.id] : [],
      ),
    ),
  ];
  if (meetingIds.length === 0) return rows;

  const viewable = await db.transcriptionSession.findMany({
    where: {
      AND: [{ id: { in: meetingIds } }, buildTranscriptionAccessWhere(userId)],
    },
    select: { id: true },
  });
  const viewableIds = new Set(viewable.map((meeting) => meeting.id));

  return rows.map((row) =>
    row.transcriptionSession && !viewableIds.has(row.transcriptionSession.id)
      ? { ...row, transcriptionSession: null }
      : row,
  );
}

/**
 * Grant holders still in the meeting's workspace — the grant branch of both
 * WHERE clauses below. `role` narrows it to one grant level.
 */
function grantWhere(
  userId: string,
  role?: GrantRole,
): Prisma.TranscriptionSessionWhereInput {
  return {
    AND: [
      { members: { some: role ? { userId, role } : { userId } } },
      { workspace: buildWorkspaceAccessWhere(userId) },
    ],
  };
}

/**
 * Prisma WHERE clause for transcription sessions a user can access.
 *
 * Use for every bulk/aggregate read over Meetings (list, weekly stats,
 * related-meeting search) so all surfaces show the same set. Mirrors
 * `getTranscriptionAccess` exactly.
 */
export function buildTranscriptionAccessWhere(
  userId: string,
): Prisma.TranscriptionSessionWhereInput {
  return {
    OR: [
      // Session owner
      { userId },
      // Grant holders still in the workspace, in every mode — on a restricted
      // meeting this is the only way in besides ownership (ADR-0092)
      grantWhere(userId),
      {
        AND: [
          { isInviteOnly: false },
          {
            OR: [
              // Attendance: linked Participant on the session
              { participants: { some: { userId } } },
              // Project-assigned sessions: project access is authoritative
              { project: buildProjectAccessWhere(userId) },
              // Project-less sessions: workspace membership (direct or via team)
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

/**
 * Prisma WHERE clause for transcription sessions a user can EDIT. Mirrors
 * `canEditTranscription` exactly: the owner, an editor grant, and — unless
 * the meeting is restricted — project edit access for project-assigned
 * sessions or a write role (never viewer; attendance never counts) in the
 * workspace for project-less ones.
 *
 * Use to scope bulk writes (`bulkArchiveTranscriptions`,
 * `bulkDeleteTranscriptions`) so they reach exactly the rows the per-row
 * `ensureTranscriptionAccess(…, "edit")` path would allow.
 */
export function buildTranscriptionEditWhere(
  userId: string,
): Prisma.TranscriptionSessionWhereInput {
  return {
    OR: [
      // Session owner
      { userId },
      // Editor grant holders still in the workspace, in every mode (ADR-0092)
      grantWhere(userId, "editor"),
      {
        AND: [
          { isInviteOnly: false },
          {
            OR: [
              // Project-assigned sessions: project edit access is authoritative
              { project: buildProjectEditWhere(userId) },
              // Project-less sessions: a write role in the workspace. A direct
              // WorkspaceUser row wins over team-linked access (as in
              // `getWorkspaceMembership`), so a direct viewer stays a viewer.
              {
                AND: [
                  { projectId: null },
                  {
                    workspace: {
                      OR: [
                        { members: { some: { userId, role: { in: ["owner", "admin", "member"] } } } },
                        {
                          teams: { some: { members: { some: { userId } } } },
                          members: { none: { userId } },
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Everyone who can view a Meeting — the inverse of
 * {@link getTranscriptionAccess}, through the shared {@link listSharedViewers}
 * (ADR-0092). Linked Participants are placement viewers; a restricted meeting
 * lists its owner and grant holders only.
 */
export async function listTranscriptionViewers(
  db: PrismaClient,
  session: TranscriptionForAccess,
): Promise<{ isPublicProject: boolean; viewers: SharedViewer[] }> {
  const [grants, participants] = await Promise.all([
    db.transcriptionSessionMember.findMany({
      where: { transcriptionSessionId: session.id },
      select: { userId: true, role: true },
    }),
    session.isInviteOnly
      ? []
      : db.transcriptionSessionParticipant.findMany({
          where: { transcriptionSessionId: session.id, userId: { not: null } },
          select: { userId: true },
        }),
  ]);
  return listSharedViewers(db, {
    ownerId: session.userId,
    projectId: session.projectId,
    workspaceId: session.workspaceId,
    isInviteOnly: session.isInviteOnly,
    grants,
    attendeeIds: participants.flatMap((p) => (p.userId ? [p.userId] : [])),
  });
}
