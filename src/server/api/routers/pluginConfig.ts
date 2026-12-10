import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { pluginRegistry } from "~/plugins/registry";
import { initializePlugins } from "~/plugins/loader";
import {
  resolvePluginStates,
  resolvePluginStatesForWorkspaces,
} from "~/server/services/plugins/resolvePluginStates";
import { requireWorkspaceMembership } from "~/server/services/access/middleware";

export const pluginConfigRouter = createTRPCRouter({
  // Get all available plugins with their enabled status
  getAvailable: protectedProcedure
    .input(
      z
        .object({
          workspaceId: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      initializePlugins();

      const allPlugins = pluginRegistry.getAllPlugins();

      // User's own configs, with workspace owner/admin choices as the fallback
      const { ownConfigs, enabledById } = await resolvePluginStates(
        ctx.db,
        ctx.session.user.id,
        input?.workspaceId ?? null,
      );

      const configMap = new Map(ownConfigs.map((c) => [c.pluginId, c]));

      return allPlugins.map((plugin) => {
        const config = configMap.get(plugin.manifest.id);
        return {
          id: plugin.manifest.id,
          name: plugin.manifest.name,
          description: plugin.manifest.description,
          version: plugin.manifest.version,
          capabilities: plugin.manifest.capabilities,
          enabled: enabledById.get(plugin.manifest.id) ?? plugin.manifest.defaultEnabled,
          settings: (config?.settings as Record<string, unknown>) ?? {},
        };
      });
    }),

  // Get enabled plugins for current workspace
  getEnabled: protectedProcedure
    .input(
      z
        .object({
          workspaceId: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      initializePlugins();

      // User's own configs, with workspace owner/admin choices as the fallback
      const { enabledById } = await resolvePluginStates(
        ctx.db,
        ctx.session.user.id,
        input?.workspaceId ?? null,
      );

      return enabledPluginIds(enabledById);
    }),

  // Enabled plugin ids for many workspaces in one call, keyed by workspace id.
  // Replaces one getEnabled per workspace (an N+1, Sentry
  // EXPONENTIAL-FRONTEND-1H). Workspaces the caller is not in get defaults.
  getEnabledForWorkspaces: protectedProcedure
    .input(z.object({ workspaceIds: z.array(z.string()).max(500) }))
    .query(async ({ ctx, input }) => {
      initializePlugins();
      const statesByWorkspace = await resolvePluginStatesForWorkspaces(
        ctx.db,
        ctx.session.user.id,
        input.workspaceIds,
      );
      const result: Record<string, string[]> = {};
      for (const [workspaceId, enabledById] of statesByWorkspace) {
        result[workspaceId] = enabledPluginIds(enabledById);
      }
      return result;
    }),

  // Toggle plugin enabled state. Only `enabled` is written: the row's
  // settings (e.g. the product plugin's saved view prefs) are left as stored.
  toggle: protectedProcedure
    .input(
      z.object({
        pluginId: z.string(),
        enabled: z.boolean(),
        // Required: the unique key is (pluginId, workspaceId, userId), and
        // NULLs never conflict in it, so a workspace-less row could not be
        // created without racing into duplicates.
        workspaceId: z.string(),
      })
    )
    .use(requireWorkspaceMembership("view"))
    .mutation(async ({ ctx, input }) => {
      const key = {
        pluginId: input.pluginId,
        workspaceId: input.workspaceId,
        userId: ctx.session.user.id,
      };

      // Create the row if there is none yet (a no-op when there is). Unlike a
      // find-then-create, two first toggles racing here both succeed.
      await ctx.db.pluginConfig.createMany({
        data: [{ ...key, enabled: input.enabled }],
        skipDuplicates: true,
      });

      return ctx.db.pluginConfig.update({
        where: { pluginId_workspaceId_userId: key },
        data: { enabled: input.enabled },
      });
    }),
});

/**
 * The plugin ids that are on: every explicit `true`, plus each plugin that is
 * on by default and not explicitly turned off.
 */
function enabledPluginIds(enabledById: Map<string, boolean>): string[] {
  const enabledIds = new Set<string>();
  for (const [pluginId, enabled] of enabledById) {
    if (enabled) enabledIds.add(pluginId);
  }
  for (const plugin of pluginRegistry.getAllPlugins()) {
    if (plugin.manifest.defaultEnabled && !enabledById.has(plugin.manifest.id)) {
      enabledIds.add(plugin.manifest.id);
    }
  }
  return Array.from(enabledIds);
}
