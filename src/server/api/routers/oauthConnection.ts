/**
 * OAuth connections for MCP clients (hosted MCP Agent PRD, D11). Every
 * procedure is `humanOnlyProcedure`: an agent credential, an OAuth access
 * token included, can never grant access to anything.
 *
 * `approve` creates an External agent for the client the first time, named
 * after it, in the workspaces the person picks on the consent page. When the
 * same client connects again, it reuses that agent and makes its workspaces
 * the ones picked this time.
 */

import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { createTRPCRouter, humanOnlyProcedure } from "~/server/api/trpc";
import { blankToNull } from "~/server/utils/blankToNull";
import {
  authorizeParamsSchema,
  authorizeSuccessRedirect,
  validateAuthorizeRequest,
} from "~/server/mcp/oauth/authorizeRequest";
import { clientKeyFor } from "~/server/mcp/oauth/clients";
import { mcpOAuthMode } from "~/server/mcp/oauth/metadata";
import { lockConnection } from "~/server/mcp/oauth/tokenGrant";
import { createExternalAgent } from "~/server/services/externalAgentCreate";
import { requireDelegableWorkspaces, setAgentWorkspaces } from "~/server/services/externalAgentAccess";
import {
  AUTHORIZATION_CODE_LIFETIME_MS,
  AUTHORIZATION_CODE_PREFIX,
  generateOAuthSecret,
} from "~/server/mcp/oauth/tokens";

const approveInput = z.object({
  request: authorizeParamsSchema,
  // At least one: an agent in no workspace connects and then sees nothing.
  workspaceIds: z.array(z.string().min(1).max(64)).min(1).max(100),
  /** The new agent's name; the client's name when blank. Ignored on reconnect. */
  agentName: z.string().trim().max(100).optional(),
});

export const oauthConnectionRouter = createTRPCRouter({
  /**
   * Approve an authorization request (Agent PRD, D11): re-validate it, find
   * the person's connection to this client or create it with a new External
   * agent, give that agent exactly the chosen workspaces, clear any
   * disconnect, and return the client's redirect URI carrying a one-time
   * code, `state` and `iss`.
   */
  approve: humanOnlyProcedure
    .input(approveInput)
    .mutation(async ({ ctx, input }) => {
      const mode = mcpOAuthMode();
      if (mode === "off") throw new TRPCError({ code: "NOT_FOUND" });
      if (mode === "admin" && !ctx.session.user.isAdmin) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Connecting apps with OAuth is limited to admins on this install for now.",
        });
      }

      const validation = await validateAuthorizeRequest(ctx.db, input.request);
      if (validation.kind !== "valid") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: validation.kind === "invalid-client" ? validation.message : "This authorization request is not valid.",
        });
      }
      const { request } = validation;
      const ownerId = ctx.session.user.id;

      // Every check reads only and runs before the transaction, so a refusal
      // writes nothing: no agent, connection or code.
      const workspaceIds = await requireDelegableWorkspaces(ctx.db, ownerId, input.workspaceIds);
      const agentName = (blankToNull(input.agentName) ?? request.client.name).slice(0, 100);

      const clientKey = clientKeyFor(request.client);
      const code = generateOAuthSecret(AUTHORIZATION_CODE_PREFIX);

      await ctx.db.$transaction(async (tx) => {
        const existing = await tx.oAuthConnection.findUnique({
          where: { ownerId_clientKey: { ownerId, clientKey } },
          select: { id: true, agent: { select: { shadowUserId: true } } },
        });

        let connectionId: string;
        if (existing) {
          // Reconnecting: the same agent, with exactly the workspaces chosen
          // this time (D11 step 3). Under the connection lock, so a refresh
          // can't run against a half-updated connection.
          await lockConnection(tx, existing.id);
          await setAgentWorkspaces(tx, existing.agent.shadowUserId, workspaceIds);
          await tx.oAuthConnection.update({
            where: { id: existing.id },
            data: {
              clientId: request.client.id,
              clientName: request.client.name,
              resource: request.resource,
              disconnectedAt: null,
            },
          });
          connectionId = existing.id;
        } else {
          // First connection: a new agent named after the client. It has no
          // key: the connection's OAuth tokens are its only credential.
          const agent = await createExternalAgent(tx, { ownerId, name: agentName, workspaceIds });
          const created = await tx.oAuthConnection.create({
            data: {
              ownerId,
              clientId: request.client.id,
              clientKey,
              clientName: request.client.name,
              agentId: agent.id,
              resource: request.resource,
            },
            select: { id: true },
          });
          connectionId = created.id;
        }

        await tx.oAuthAuthorizationCode.create({
          data: {
            connectionId,
            codeHash: code.hash,
            codeChallenge: request.codeChallenge,
            redirectUri: request.redirectUri,
            expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_LIFETIME_MS),
          },
        });
      });

      return { redirectTo: authorizeSuccessRedirect(request.redirectUri, code.secret, request.state) };
    }),
});
