import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "@prisma/client";
import {
  createTRPCRouter,
  humanOnlyProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import {
  canManageProjectMembers,
  getProjectAccess,
  requireProjectAccess,
} from "~/server/services/access";
import { sendProjectInvitationEmail } from "~/server/services/EmailService";
import {
  PROJECT_INVITATION_ROLES,
  PROJECT_INVITATION_TTL_MS,
  acceptProjectInvitation,
  invitationEmailMatches,
  normalizeInviteEmail,
  projectPath,
} from "~/server/services/projectInvitations";
import { generateProjectInviteUrl, generateSecureToken } from "~/server/utils/tokens";
import { getPublicBaseUrlFromEnv } from "~/lib/urls";
import { reportHandledErrorServer } from "~/server/utils/reportHandledErrorServer";

/**
 * Notion-style guest invites: invite an email address to one project. The
 * invitee sees that project only, under the synthesized "guest" workspace role.
 * See `services/projectInvitations.ts` and dev-docs/ACCESS_CONTROL.md.
 */

const projectForInvite = {
  id: true,
  name: true,
  slug: true,
  createdById: true,
  workspace: { select: { slug: true, name: true } },
} as const;

/** Load an invitation by id and check the caller may manage its project's members. */
async function loadManageableInvitation(
  db: PrismaClient,
  userId: string,
  invitationId: string,
) {
  const invitation = await db.projectInvitation.findUnique({
    where: { id: invitationId },
    include: { project: { select: projectForInvite } },
  });
  if (!invitation) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Invitation not found" });
  }
  const access = await getProjectAccess(db, userId, invitation.projectId);
  if (!canManageProjectMembers(access)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only people who can manage this project's members can change its invitations",
    });
  }
  return invitation;
}

function sendInviteEmail(params: {
  to: string;
  projectName: string;
  workspaceName: string;
  inviterName: string;
  role: string;
  ctaUrl: string;
  projectId: string;
}): void {
  const { projectId, ...email } = params;
  sendProjectInvitationEmail(email).catch((err: unknown) => {
    console.error("[projectInvitation] Failed to send invitation email:", err);
    reportHandledErrorServer(err, {
      area: "project-invitation-email",
      context: { projectId, recipientEmail: params.to },
    });
  });
}

export const projectInvitationRouter = createTRPCRouter({
  /**
   * Invite an email address to the project. An address that already has an
   * account is added as a member straight away; any other address gets a
   * pending invitation and an email linking to /project-invite/<token>.
   */
  invite: humanOnlyProcedure
    .input(
      z.object({
        projectId: z.string(),
        email: z.string().email(),
        role: z.enum(PROJECT_INVITATION_ROLES).default("editor"),
      }),
    )
    .use(requireProjectAccess("manage_members"))
    .mutation(async ({ ctx, input }) => {
      const email = normalizeInviteEmail(input.email);
      const project = await ctx.db.project.findUnique({
        where: { id: input.projectId },
        select: projectForInvite,
      });
      if (!project) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      }
      const path = projectPath(project);
      if (!project.workspace || !path) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Move this project into a workspace before inviting people to it",
        });
      }
      const inviterName =
        ctx.session.user.name ?? ctx.session.user.email ?? "Someone";

      const existingUser = await ctx.db.user.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
        select: { id: true, name: true, email: true, isAgent: true },
      });

      if (existingUser) {
        if (existingUser.isAgent) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "That address belongs to an agent — add it from the member search instead",
          });
        }
        const alreadyMember =
          existingUser.id === project.createdById ||
          (await ctx.db.projectMember.findUnique({
            where: {
              projectId_userId: { projectId: project.id, userId: existingUser.id },
            },
            select: { id: true },
          })) !== null;
        if (alreadyMember) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This person is already a member of the project",
          });
        }
        const member = await ctx.db.projectMember.create({
          data: {
            projectId: project.id,
            userId: existingUser.id,
            role: input.role,
            name: existingUser.name ?? existingUser.email ?? "Member",
            responsibilities: [],
          },
        });
        sendInviteEmail({
          to: email,
          projectName: project.name,
          workspaceName: project.workspace.name,
          inviterName,
          role: input.role,
          ctaUrl: `${getPublicBaseUrlFromEnv()}${path}`,
          projectId: project.id,
        });
        return { type: "member_added" as const, member };
      }

      const existingInvitation = await ctx.db.projectInvitation.findUnique({
        where: { projectId_email: { projectId: project.id, email } },
        select: { status: true, expiresAt: true },
      });
      if (
        existingInvitation?.status === "pending" &&
        existingInvitation.expiresAt > new Date()
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This address already has a pending invitation — resend it instead",
        });
      }

      const token = generateSecureToken();
      const expiresAt = new Date(Date.now() + PROJECT_INVITATION_TTL_MS);
      const invitation = await ctx.db.projectInvitation.upsert({
        where: { projectId_email: { projectId: project.id, email } },
        update: {
          token,
          role: input.role,
          status: "pending",
          expiresAt,
          acceptedAt: null,
          createdById: ctx.session.user.id,
        },
        create: {
          projectId: project.id,
          email,
          role: input.role,
          token,
          expiresAt,
          createdById: ctx.session.user.id,
        },
        select: { id: true, email: true, role: true, expiresAt: true },
      });

      const inviteUrl = generateProjectInviteUrl(token);
      sendInviteEmail({
        to: email,
        projectName: project.name,
        workspaceName: project.workspace.name,
        inviterName,
        role: input.role,
        ctaUrl: inviteUrl,
        projectId: project.id,
      });

      return { type: "invitation_created" as const, invitation, inviteUrl };
    }),

  /** Pending invitations for the project, for the Members tab. */
  list: humanOnlyProcedure
    .input(z.object({ projectId: z.string() }))
    .use(requireProjectAccess("manage_members"))
    .query(async ({ ctx, input }) => {
      const invitations = await ctx.db.projectInvitation.findMany({
        where: { projectId: input.projectId, status: "pending" },
        select: {
          id: true,
          email: true,
          role: true,
          token: true,
          expiresAt: true,
          createdAt: true,
          createdBy: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "desc" },
      });
      const now = new Date();
      return invitations.map(({ token, ...invitation }) => ({
        ...invitation,
        isExpired: invitation.expiresAt < now,
        inviteUrl: generateProjectInviteUrl(token),
      }));
    }),

  cancel: humanOnlyProcedure
    .input(z.object({ invitationId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const invitation = await loadManageableInvitation(
        ctx.db,
        ctx.session.user.id,
        input.invitationId,
      );
      if (invitation.status !== "pending") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only a pending invitation can be cancelled",
        });
      }
      await ctx.db.projectInvitation.update({
        where: { id: invitation.id },
        data: { status: "cancelled" },
      });
      return { success: true };
    }),

  /** New token and expiry, and the email again. The old link stops working. */
  resend: humanOnlyProcedure
    .input(z.object({ invitationId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const invitation = await loadManageableInvitation(
        ctx.db,
        ctx.session.user.id,
        input.invitationId,
      );
      if (invitation.status !== "pending") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only a pending invitation can be resent",
        });
      }
      const token = generateSecureToken();
      await ctx.db.projectInvitation.update({
        where: { id: invitation.id },
        data: {
          token,
          expiresAt: new Date(Date.now() + PROJECT_INVITATION_TTL_MS),
        },
      });
      const inviteUrl = generateProjectInviteUrl(token);
      sendInviteEmail({
        to: invitation.email,
        projectName: invitation.project.name,
        workspaceName: invitation.project.workspace?.name ?? "a workspace",
        inviterName: ctx.session.user.name ?? ctx.session.user.email ?? "Someone",
        role: invitation.role,
        ctaUrl: inviteUrl,
        projectId: invitation.projectId,
      });
      return { success: true, inviteUrl };
    }),

  /**
   * What the /project-invite/<token> page shows. Public: the token identifies
   * the invitation, it does not authenticate (ADR-0056). It reveals the
   * project's and inviter's names, nothing about the workspace's members.
   */
  getByToken: publicProcedure
    .input(z.object({ token: z.string() }))
    .query(async ({ ctx, input }) => {
      const invitation = await ctx.db.projectInvitation.findUnique({
        where: { token: input.token },
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          expiresAt: true,
          projectId: true,
          project: { select: projectForInvite },
          createdBy: { select: { name: true, image: true } },
        },
      });
      if (!invitation || invitation.status === "cancelled") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Invalid invitation link" });
      }

      const viewer = ctx.session?.user ?? null;
      const isMember = viewer
        ? viewer.id === invitation.project.createdById ||
          (await ctx.db.projectMember.findUnique({
            where: {
              projectId_userId: { projectId: invitation.projectId, userId: viewer.id },
            },
            select: { id: true },
          })) !== null
        : false;

      return {
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        projectName: invitation.project.name,
        workspaceName: invitation.project.workspace?.name ?? null,
        inviterName: invitation.createdBy.name,
        inviterImage: invitation.createdBy.image,
        isExpired: invitation.expiresAt < new Date(),
        isLoggedIn: viewer !== null,
        isForCurrentUser: invitationEmailMatches(invitation.email, viewer?.email),
        isMember,
        // Only for someone who can open it; the token holder is not yet one.
        projectPath: isMember ? projectPath(invitation.project) : null,
      };
    }),

  /**
   * Decline as the invited address. Without this the invitation would stay
   * pending, and the next sign-in would auto-accept it anyway.
   */
  decline: humanOnlyProcedure
    .input(z.object({ token: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const invitation = await ctx.db.projectInvitation.findUnique({
        where: { token: input.token },
        select: { id: true, email: true, status: true },
      });
      if (!invitation || invitation.status === "cancelled") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Invalid invitation link" });
      }
      if (!invitationEmailMatches(invitation.email, ctx.session.user.email)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This invitation was sent to a different email address",
        });
      }
      if (invitation.status !== "pending") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only a pending invitation can be declined",
        });
      }
      // Conditional, so an accept that landed first is never overwritten.
      await ctx.db.projectInvitation.updateMany({
        where: { id: invitation.id, status: "pending" },
        data: { status: "declined" },
      });
      return { success: true };
    }),

  /** Accept as the invited address. The signed-in email must match it. */
  accept: humanOnlyProcedure
    .input(z.object({ token: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const invitation = await ctx.db.projectInvitation.findUnique({
        where: { token: input.token },
        include: { project: { select: projectForInvite } },
      });
      if (!invitation || invitation.status === "cancelled") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Invalid invitation link" });
      }
      if (!invitationEmailMatches(invitation.email, ctx.session.user.email)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This invitation was sent to a different email address",
        });
      }
      const path = projectPath(invitation.project);
      if (invitation.status === "accepted") {
        // Already accepted (often by the sign-up auto-accept): just go there.
        return { projectPath: path };
      }
      if (invitation.status !== "pending") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This invitation was declined. Ask for a new one.",
        });
      }
      if (invitation.expiresAt < new Date()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This invitation has expired" });
      }
      await acceptProjectInvitation(ctx.db, invitation, {
        id: ctx.session.user.id,
        name: ctx.session.user.name ?? null,
        email: ctx.session.user.email ?? null,
      });
      return { projectPath: path };
    }),
});
