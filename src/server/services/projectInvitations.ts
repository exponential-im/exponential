import type { PrismaClient } from "@prisma/client";

/**
 * Project invitations: an email invite to one project for someone outside its
 * workspace (a guest). Accepting one creates a ProjectMember, and that row is
 * what gives the guest the synthesized "guest" workspace role.
 *
 * Shared by the `projectInvitation` router (explicit accept on
 * /project-invite/<token>) and `acceptPendingInvitationsForUser` (auto-accept
 * when the invited address signs up or signs in some other way).
 */

/**
 * `ProjectInvitation.status`: `pending` until the invitee accepts or declines
 * it, or someone cancels it. Only `pending` rows are listed, auto-accepted at
 * sign-in, or count for invite-only sign-up; inviting the address again resets
 * a declined or cancelled row to `pending`.
 */
export type ProjectInvitationStatus = "pending" | "accepted" | "declined" | "cancelled";

/** Roles a guest can be invited with. `admin` stays for workspace people. */
export const PROJECT_INVITATION_ROLES = ["editor", "viewer"] as const;
export type ProjectInvitationRole = (typeof PROJECT_INVITATION_ROLES)[number];

/** Same lifetime as workspace and team invitations. */
export const PROJECT_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Invitations are stored and matched lowercased. Auth.js lowercases the
 * sign-in address, so a mixed-case invite would otherwise never match.
 */
export function normalizeInviteEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** True when the signed-in address is the one the invitation was sent to. */
export function invitationEmailMatches(
  invitationEmail: string,
  sessionEmail: string | null | undefined,
): boolean {
  if (!sessionEmail) return false;
  return normalizeInviteEmail(invitationEmail) === normalizeInviteEmail(sessionEmail);
}

/** App path of a project; null when the project has no workspace. */
export function projectPath(project: {
  id: string;
  slug: string;
  workspace: { slug: string } | null;
}): string | null {
  if (!project.workspace) return null;
  return `/w/${project.workspace.slug}/projects/${project.slug}-${project.id}`;
}

/**
 * Mark the invitation accepted and make the user a project member with the
 * invited role. An existing membership keeps its role: accepting an invite
 * never downgrades someone who already had more access.
 */
export async function acceptProjectInvitation(
  db: PrismaClient,
  invitation: { id: string; projectId: string; role: string },
  user: { id: string; name: string | null; email: string | null },
  now: Date = new Date(),
): Promise<void> {
  await db.$transaction([
    db.projectInvitation.update({
      where: { id: invitation.id },
      data: { status: "accepted", acceptedAt: now },
    }),
    db.projectMember.upsert({
      where: {
        projectId_userId: { projectId: invitation.projectId, userId: user.id },
      },
      create: {
        projectId: invitation.projectId,
        userId: user.id,
        role: invitation.role,
        name: user.name ?? user.email ?? "Member",
        responsibilities: [],
      },
      update: {},
    }),
  ]);
}
