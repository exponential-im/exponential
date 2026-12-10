import type { PluginConfig, PrismaClient } from "@prisma/client";

/** Workspace roles whose plugin choices become the default for everyone else. */
const WORKSPACE_DEFAULT_ROLES = ["owner", "admin"];

export interface ResolvedPluginStates {
  /** The caller's own PluginConfig rows for this scope (carry per-user settings). */
  ownConfigs: PluginConfig[];
  /**
   * Explicit enabled/disabled state per plugin id. Plugins absent from the map
   * fall back to their manifest's `defaultEnabled`.
   */
  enabledById: Map<string, boolean>;
}

/**
 * Resolves which plugins are switched on for a user in a workspace.
 *
 * PluginConfig rows are keyed per user, but toggling a plugin on the workspace
 * plugins page is meant to be a workspace decision. So, per plugin:
 *   1. the user's own row wins;
 *   2. otherwise the most recent choice by a workspace owner/admin applies —
 *      this is what makes a newly added member see e.g. Products;
 *   3. otherwise the caller falls back to the manifest default.
 *
 * Step 2 only applies when the user is a member of the workspace, so
 * non-members learn nothing about its configuration.
 */
export async function resolvePluginStates(
  db: PrismaClient,
  userId: string,
  workspaceId: string | null,
): Promise<ResolvedPluginStates> {
  const [ownConfigs, workspaceDefaults] = await Promise.all([
    db.pluginConfig.findMany({ where: { userId, workspaceId } }),
    workspaceId ? loadWorkspaceDefaults(db, userId, workspaceId) : new Map<string, boolean>(),
  ]);

  const enabledById = new Map(workspaceDefaults);
  for (const config of ownConfigs) {
    enabledById.set(config.pluginId, config.enabled);
  }

  return { ownConfigs, enabledById };
}

async function loadWorkspaceDefaults(
  db: PrismaClient,
  userId: string,
  workspaceId: string,
): Promise<Map<string, boolean>> {
  const defaults = new Map<string, boolean>();

  // One query for both the membership check and the owner/admin list.
  const relevantMembers = await db.workspaceUser.findMany({
    where: {
      workspaceId,
      OR: [{ userId }, { role: { in: WORKSPACE_DEFAULT_ROLES } }],
    },
    select: { userId: true, role: true },
  });
  if (!relevantMembers.some((m) => m.userId === userId)) return defaults;

  const adminIds = relevantMembers
    .filter((m) => WORKSPACE_DEFAULT_ROLES.includes(m.role))
    .map((m) => m.userId);
  if (adminIds.length === 0) return defaults;

  // Note: updatedAt also moves on settings-only writes (e.g. product view
  // prefs), so when admins disagree the "latest choice" is approximate.
  const adminConfigs = await db.pluginConfig.findMany({
    where: { workspaceId, userId: { in: adminIds } },
    select: { pluginId: true, enabled: true },
    orderBy: { updatedAt: "desc" },
  });

  // Newest first, so the first row seen per plugin is the latest admin choice.
  for (const config of adminConfigs) {
    if (!defaults.has(config.pluginId)) {
      defaults.set(config.pluginId, config.enabled);
    }
  }
  return defaults;
}

/**
 * `resolvePluginStates` for many workspaces at once, in three queries however
 * many workspaces are asked for. The command palette needs every workspace's
 * plugins; asking one workspace at a time was an N+1 (Sentry
 * EXPONENTIAL-FRONTEND-1H). Same rules as the single-workspace version:
 * own row, then latest owner/admin choice (members only), then the default.
 */
export async function resolvePluginStatesForWorkspaces(
  db: PrismaClient,
  userId: string,
  workspaceIds: string[],
): Promise<Map<string, Map<string, boolean>>> {
  const ids = [...new Set(workspaceIds)];
  const result = new Map<string, Map<string, boolean>>(
    ids.map((id) => [id, new Map<string, boolean>()]),
  );
  if (ids.length === 0) return result;

  const [ownConfigs, relevantMembers] = await Promise.all([
    db.pluginConfig.findMany({
      where: { userId, workspaceId: { in: ids } },
      select: { workspaceId: true, pluginId: true, enabled: true },
    }),
    db.workspaceUser.findMany({
      where: {
        workspaceId: { in: ids },
        OR: [{ userId }, { role: { in: WORKSPACE_DEFAULT_ROLES } }],
      },
      select: { workspaceId: true, userId: true, role: true },
    }),
  ]);

  // Only workspaces the caller belongs to take owner/admin defaults.
  const memberOf = new Set(
    relevantMembers.filter((m) => m.userId === userId).map((m) => m.workspaceId),
  );
  const adminsByWorkspace = new Map<string, Set<string>>();
  for (const m of relevantMembers) {
    if (!memberOf.has(m.workspaceId) || !WORKSPACE_DEFAULT_ROLES.includes(m.role)) continue;
    const admins = adminsByWorkspace.get(m.workspaceId) ?? new Set<string>();
    admins.add(m.userId);
    adminsByWorkspace.set(m.workspaceId, admins);
  }

  const adminIds = [...new Set([...adminsByWorkspace.values()].flatMap((s) => [...s]))];
  const adminConfigs =
    adminIds.length === 0
      ? []
      : await db.pluginConfig.findMany({
          where: { workspaceId: { in: [...adminsByWorkspace.keys()] }, userId: { in: adminIds } },
          select: { workspaceId: true, userId: true, pluginId: true, enabled: true },
          orderBy: { updatedAt: "desc" },
        });

  // Newest first, so the first admin row seen per (workspace, plugin) wins.
  for (const config of adminConfigs) {
    if (!config.workspaceId) continue;
    // A user can be an admin in one workspace and a plain member in another.
    if (!adminsByWorkspace.get(config.workspaceId)?.has(config.userId)) continue;
    const states = result.get(config.workspaceId);
    if (states && !states.has(config.pluginId)) states.set(config.pluginId, config.enabled);
  }

  for (const config of ownConfigs) {
    if (config.workspaceId) result.get(config.workspaceId)?.set(config.pluginId, config.enabled);
  }

  return result;
}
