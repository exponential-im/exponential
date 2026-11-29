import type { PrismaClient } from "@prisma/client";

import { parseDictation } from "./DictationParser";
import type { ProjectForMatching } from "./types";
import { buildProjectAccessWhere } from "~/server/services/access";
import { loadWorkspaceFallbacks } from "~/server/services/actions/resolveActionWorkspace";
import { findPersonalWorkspaceId } from "~/server/services/assistant/personalWorkspace";

export interface ParseActionInputResult {
  name: string;
  scheduledStart: Date | null;
  dueDate: Date | null;
  projectId: string | null;
  /**
   * The workspace project matching ran in: the one passed, else the user's
   * default workspace (when writable), else their Personal one. Null when an
   * explicit `projectId` skipped matching, or the user has no workspace. A
   * caller files a project-less Action here, so it lands where the text was
   * matched.
   */
  workspaceId: string | null;
  parsingMetadata: {
    originalInput: string;
    datePhrase: string | null;
    projectPhrase: string | null;
    matchedProject: { id: string; name: string } | null;
  } | null;
}

export interface ParseActionInputOptions {
  /** If provided, skip project matching and use this projectId */
  projectId?: string;
  /** Whether to parse natural language (default: true) */
  parseNaturalLanguage?: boolean;
  /**
   * The workspace to match projects in. Without it, the user's default
   * workspace (when writable), else their Personal workspace. Matching never
   * looks across workspaces (D-0103).
   */
  workspaceId?: string;
}

/**
 * Parse action input text to extract name, due date, and project.
 * Shared helper used by quickCreate API and Slack integration.
 *
 * @param input - Raw action text (e.g., "Call John tomorrow for sales project")
 * @param userId - User ID to fetch projects for
 * @param db - Prisma client instance
 * @param options - Optional configuration
 * @returns Parsed action details with cleaned name, dueDate, and projectId
 */
export async function parseActionInput(
  input: string,
  userId: string,
  db: PrismaClient,
  options?: ParseActionInputOptions
): Promise<ParseActionInputResult> {
  const shouldParse = options?.parseNaturalLanguage ?? true;
  const explicitProjectId = options?.projectId ?? null;

  if (!shouldParse) {
    return {
      name: input.trim(),
      scheduledStart: null,
      dueDate: null,
      projectId: explicitProjectId,
      workspaceId: options?.workspaceId ?? null,
      parsingMetadata: null,
    };
  }

  // A passed projectId is the target: no project matching at all, so a name
  // in the text can never redirect it. Otherwise candidates are the user's
  // open projects in ONE workspace, never every project they can reach: a
  // capture filed in one workspace must not land in a same-named project in
  // another (D-0103).
  let workspaceId: string | null = options?.workspaceId ?? null;
  if (!explicitProjectId && !workspaceId) {
    const fallbacks = await loadWorkspaceFallbacks(db, userId, { includeDefault: true });
    workspaceId = fallbacks.writableDefaultWorkspaceId ?? fallbacks.personalWorkspaceId;
  }
  // Personal projects (no workspace of their own) belong with the user's
  // Personal workspace: they are candidates when matching runs there, or when
  // the user has no workspace at all. Never alongside a team workspace.
  const includePersonalProjects =
    !explicitProjectId &&
    (!workspaceId || workspaceId === (await findPersonalWorkspaceId(db, userId)));
  const userProjects: ProjectForMatching[] = explicitProjectId
    ? []
    : await db.project.findMany({
        where: {
          ...buildProjectAccessWhere(userId),
          status: { not: "COMPLETED" },
          AND: [
            {
              OR: [
                ...(workspaceId ? [{ workspaceId }] : []),
                ...(includePersonalProjects ? [{ workspaceId: null, createdById: userId }] : []),
              ],
            },
          ],
        },
        select: {
          id: true,
          name: true,
        },
      });

  // Parse the input
  const parsed = parseDictation(input, userProjects);

  const finalProjectId = explicitProjectId ?? parsed.matchedProject?.id ?? null;

  return {
    name: parsed.cleanedName,
    scheduledStart: parsed.scheduledStart,
    dueDate: parsed.dueDate,
    projectId: finalProjectId,
    workspaceId: explicitProjectId ? (options?.workspaceId ?? null) : workspaceId,
    parsingMetadata: {
      originalInput: parsed.originalInput,
      datePhrase: parsed.extractionDetails.datePhrase,
      projectPhrase: parsed.extractionDetails.projectPhrase,
      matchedProject: parsed.matchedProject
        ? { id: parsed.matchedProject.id, name: parsed.matchedProject.name }
        : null,
    },
  };
}
