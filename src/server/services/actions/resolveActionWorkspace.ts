import type { PrismaClient } from "@prisma/client";
import {
  canEditWorkspaceContent,
  getWorkspaceMembership,
} from "~/server/services/access/resolvers/workspaceResolver";
import { findPersonalWorkspaceId } from "~/server/services/assistant/personalWorkspace";

/** Where a new Action's workspace came from. */
export type ActionWorkspaceSource = "project" | "requested" | "default" | "personal" | "none";

export interface ActionWorkspaceCandidates {
  /** A project was given (or matched). */
  hasProject: boolean;
  /** That project's workspace; null for a personal project. */
  projectWorkspaceId: string | null;
  /** The workspace the caller named. */
  requestedWorkspaceId: string | null;
  /** `User.defaultWorkspaceId`, only when the user may write there. */
  writableDefaultWorkspaceId: string | null;
  /** The user's Personal workspace (`type: "personal"`, owned by them). */
  personalWorkspaceId: string | null;
}

/**
 * The workspace a new Action lands in (D-0103), in order: the project's
 * workspace (a project dictates its own; a caller can't launder a row into a
 * foreign workspace by naming one), the requested workspace, the user's
 * default workspace, then their Personal workspace. Never null for an
 * onboarded user.
 *
 * A personal project (no workspace) skips the default workspace: filing its
 * Action there would show a private project's work to that workspace's
 * members. It lands in the requested workspace if one was named, else in the
 * user's own Personal workspace.
 */
export function pickActionWorkspace(c: ActionWorkspaceCandidates): {
  workspaceId: string | null;
  source: ActionWorkspaceSource;
} {
  if (c.projectWorkspaceId) return { workspaceId: c.projectWorkspaceId, source: "project" };
  if (c.requestedWorkspaceId) return { workspaceId: c.requestedWorkspaceId, source: "requested" };
  if (!c.hasProject && c.writableDefaultWorkspaceId) {
    return { workspaceId: c.writableDefaultWorkspaceId, source: "default" };
  }
  if (c.personalWorkspaceId) return { workspaceId: c.personalWorkspaceId, source: "personal" };
  return { workspaceId: null, source: "none" };
}

/**
 * The fallbacks `pickActionWorkspace` needs when neither a project workspace
 * nor a requested one decides: the user's default workspace when they may
 * write there, and their Personal workspace. Read only when needed.
 */
export async function loadWorkspaceFallbacks(
  db: PrismaClient,
  userId: string,
  options: { includeDefault: boolean },
): Promise<{ writableDefaultWorkspaceId: string | null; personalWorkspaceId: string | null }> {
  let writableDefaultWorkspaceId: string | null = null;
  if (options.includeDefault) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { defaultWorkspaceId: true },
    });
    const defaultId = user?.defaultWorkspaceId ?? null;
    if (defaultId) {
      const membership = await getWorkspaceMembership(db, userId, defaultId);
      if (canEditWorkspaceContent(membership?.role ?? null)) writableDefaultWorkspaceId = defaultId;
    }
  }
  const personalWorkspaceId = writableDefaultWorkspaceId
    ? null
    : await findPersonalWorkspaceId(db, userId);
  return { writableDefaultWorkspaceId, personalWorkspaceId };
}

/**
 * Resolve the workspace for a new Action: `pickActionWorkspace` with the
 * fallbacks read only when the project and the request leave it open.
 */
export async function resolveActionWorkspace(
  db: PrismaClient,
  userId: string,
  input: { hasProject: boolean; projectWorkspaceId: string | null; requestedWorkspaceId: string | null },
): Promise<{ workspaceId: string | null; source: ActionWorkspaceSource }> {
  const decided = input.projectWorkspaceId ?? input.requestedWorkspaceId;
  const fallbacks = decided
    ? { writableDefaultWorkspaceId: null, personalWorkspaceId: null }
    : await loadWorkspaceFallbacks(db, userId, { includeDefault: !input.hasProject });
  return pickActionWorkspace({ ...input, ...fallbacks });
}
