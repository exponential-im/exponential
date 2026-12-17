/**
 * The project connect flow, second half: the person picks which repository of
 * a GitHub App installation a project uses. Everything here is looked up on
 * the server from the integration's own record; nothing the browser sends is
 * trusted beyond the integration id and the repository id.
 */
import type { PrismaClient } from "@prisma/client";
import { canEditProject, getProjectAccess } from "~/server/services/access";

interface CredentialRow {
  keyType: string;
  key: string;
}

/** The GitHub App installation id stored with a project integration, or null. */
export function installationIdFromCredentials(
  credentials: CredentialRow[],
): number | null {
  const metadata = credentials.find((c) => c.keyType === "github_metadata");
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata.key);
    const id = Number((parsed as { installationId?: unknown } | null)?.installationId);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * The caller's own GitHub project integration and its installation id. Null
 * when there is no such integration, it belongs to someone else, it has no
 * installation, or the caller can no longer edit a project that uses it: the
 * caller gets the same answer in each case.
 */
export async function findOwnedProjectInstallation(
  db: PrismaClient,
  userId: string,
  integrationId: string,
): Promise<{ integrationId: string; installationId: number } | null> {
  const integration = await db.integration.findFirst({
    where: { id: integrationId, userId, provider: "github" },
    select: {
      id: true,
      credentials: { select: { keyType: true, key: true } },
      workflows: {
        where: { projectId: { not: null } },
        select: { projectId: true },
      },
    },
  });
  if (!integration) return null;
  // Connecting checked this once. The person may have lost access since.
  const projectIds = new Set(integration.workflows.flatMap(({ projectId }) => projectId ?? []));
  for (const projectId of projectIds) {
    if (!canEditProject(await getProjectAccess(db, userId, projectId))) return null;
  }
  const installationId = installationIdFromCredentials(integration.credentials);
  return installationId ? { integrationId: integration.id, installationId } : null;
}

/** What the repository picker shows. No token and no permissions detail. */
export interface SelectableRepository {
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  private: boolean;
  language: string | null;
  description: string | null;
}

export function toSelectableRepository(repo: {
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  private: boolean;
  language?: string | null;
  description?: string | null;
}): SelectableRepository {
  return {
    id: repo.id,
    name: repo.name,
    full_name: repo.full_name,
    html_url: repo.html_url,
    private: repo.private,
    language: repo.language ?? null,
    description: repo.description ?? null,
  };
}
