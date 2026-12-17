/**
 * Where a bare meeting link (`/session/[id]`, the recording redirect) sends
 * its viewer: the meeting's project tab, else its workspace, else the
 * recordings list.
 *
 * Returns null for a signed-out viewer, a missing meeting, and a meeting the
 * viewer cannot see, so the three look the same to the caller. Resolving the
 * id without this check would hand a workspace and project slug to anyone
 * who knew or guessed a meeting id (ADR-0092).
 */
import type { PrismaClient } from "@prisma/client";
import { buildTranscriptionAccessWhere } from "~/server/services/access";

export async function resolveMeetingRedirectPath(
  db: PrismaClient,
  viewerId: string | null | undefined,
  meetingId: string,
): Promise<string | null> {
  if (!viewerId) return null;

  const meeting = await db.transcriptionSession.findFirst({
    where: {
      AND: [{ id: meetingId }, buildTranscriptionAccessWhere(viewerId)],
    },
    select: {
      project: {
        select: {
          id: true,
          slug: true,
          workspace: { select: { slug: true } },
        },
      },
      workspace: { select: { slug: true } },
    },
  });
  if (!meeting) return null;

  const workspaceSlug = meeting.project?.workspace?.slug ?? meeting.workspace?.slug;
  if (workspaceSlug && meeting.project) {
    return `/w/${workspaceSlug}/projects/${meeting.project.slug}-${meeting.project.id}?tab=transcriptions`;
  }
  // A workspace but no project: the workspace home.
  if (workspaceSlug) return `/w/${workspaceSlug}`;
  // A personal meeting: the recordings list.
  return "/recordings";
}
