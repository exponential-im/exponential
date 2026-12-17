/**
 * Connecting an MCP client with OAuth (hosted MCP Agent PRD, D11 and V3): the
 * consent screen creates an External agent named after the client, in the
 * workspaces the person ticks, and the client's token then lists tools.
 *
 * The client is played here: it registers through the API, its redirect is
 * caught with `page.route`, and the code exchange and `tools/list` go through
 * `request`. See dev-docs/AGENT_VISUAL_TESTING.md.
 */
import crypto from "crypto";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();

/** First hit on a `next dev` route pays the compile + client fetch cost. */
const FIRST_PAINT_TIMEOUT = 60_000;
const REDIRECT_URI = "http://127.0.0.1:47199/callback";

/** Register a client and open its consent screen; resolves the callback URL once approved. */
async function startConnecting(page: Page, request: APIRequestContext, clientName: string) {
  const registration = await request.post("/api/oauth/register", {
    data: { client_name: clientName, redirect_uris: [REDIRECT_URI] },
  });
  expect(registration.status()).toBe(201);
  const { client_id: clientId } = (await registration.json()) as { client_id: string };

  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

  // The client's loopback listener: catch the redirect instead of following it.
  const callback = new Promise<URL>((resolve) => {
    void page.route(`${REDIRECT_URI}**`, async (route) => {
      resolve(new URL(route.request().url()));
      await route.fulfill({ body: "Done: you can close this tab." });
    });
  });

  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state: "e2e-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
  });
  await page.goto(`/oauth/authorize?${query.toString()}`);
  return { clientId, verifier, callback };
}

/** Exchange the code like the client would, and call `tools/list` with the token. */
async function exchangeAndListTools(
  request: APIRequestContext,
  { clientId, verifier, code }: { clientId: string; verifier: string; code: string },
) {
  const token = await request.post("/api/oauth/token", {
    form: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: verifier },
  });
  expect(token.status()).toBe(200);
  const { access_token: accessToken } = (await token.json()) as { access_token: string };

  const tools = await request.post("/api/mcp", {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  return { accessToken, tools };
}

test.describe("Connect an MCP client with OAuth", () => {
  test("approving creates an agent named after the client, its token lists tools, and Disconnect cuts it off", async ({
    page,
    request,
  }) => {
    const clientName = `E2E OAuth client ${Date.now()}`;
    const { clientId, verifier, callback } = await startConnecting(page, request, clientName);

    // Step 1: the agent is named after the client; tick one workspace.
    await expect(page.getByRole("heading", { name: `Set up an agent for ${clientName}` })).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    await expect(page.getByLabel("Agent name")).toHaveValue(clientName);
    await page.getByRole("checkbox", { name: fixture.otherWorkspaceName, exact: true }).check();
    await page.getByRole("button", { name: "Continue" }).click();

    // Step 2: what approving does, then approve.
    await expect(page.getByRole("heading", { name: `Approve ${clientName}` })).toBeVisible();
    await test.info().attach("oauth-consent-approve", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: `Approve ${clientName}` }).click();

    const redirect = await callback;
    expect(redirect.searchParams.get("state")).toBe("e2e-state");
    const code = redirect.searchParams.get("code") ?? "";
    expect(code).toMatch(/^exp_oac_/);

    const { accessToken, tools } = await exchangeAndListTools(request, { clientId, verifier, code });
    expect(tools.status()).toBe(200);
    const listed = (await tools.json()) as { result?: { tools?: unknown[] } };
    expect(listed.result?.tools?.length ?? 0).toBeGreaterThan(0);

    // The agent exists, in exactly the workspace ticked. Then clean up.
    await page.goto("/settings/agents");
    const card = page.locator(".mantine-Paper-root").filter({ hasText: clientName });
    await expect(card).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
    await expect(card.getByText(fixture.otherWorkspaceName, { exact: true })).toBeVisible();
    await expect(card.getByText(fixture.workspaceName, { exact: true })).toHaveCount(0);
    // Labelled as connected with OAuth: the badge, and the app with its times.
    await expect(card.getByText("Connected with OAuth")).toHaveCount(2);
    await expect(card.getByText(/· connected .* · last used /)).toBeVisible();
    await card.screenshot({ path: test.info().outputPath("agent-card-connected.png") });

    // Disconnect: the app's next call is refused, and the agent stays.
    await card.getByRole("button", { name: `Disconnect ${clientName}` }).click();
    await expect(card.getByText(/· disconnected /)).toBeVisible();
    await expect(card.getByText("Connected with OAuth")).toHaveCount(1); // the section, no badge
    const afterDisconnect = await request.post("/api/mcp", {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    });
    expect(afterDisconnect.status()).toBe(401);
    await card.screenshot({ path: test.info().outputPath("agent-card-disconnected.png") });

    await card.getByRole("button", { name: /Delete agent/ }).click();
    await expect(page.getByText(clientName)).toHaveCount(0);
  });

  test("connecting the same client again reuses its agent and sets its workspaces", async ({ page, request }) => {
    const clientName = `E2E OAuth reconnect ${Date.now()}`;

    // First connection: the "other" workspace only.
    const first = await startConnecting(page, request, clientName);
    await expect(page.getByRole("heading", { name: `Set up an agent for ${clientName}` })).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    await page.getByRole("checkbox", { name: fixture.otherWorkspaceName, exact: true }).check();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: `Approve ${clientName}` }).click();
    await first.callback;
    await page.unroute(`${REDIRECT_URI}**`);

    // The client registers again, as clients do: a new client_id, the same name and redirect.
    const second = await startConnecting(page, request, clientName);
    await expect(page.getByRole("heading", { name: `Reconnect ${clientName}` })).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    await expect(page.getByLabel("Agent name")).toHaveCount(0);
    const other = page.getByRole("checkbox", { name: fixture.otherWorkspaceName, exact: true });
    await expect(other).toBeChecked();
    await page.getByRole("checkbox", { name: fixture.workspaceName, exact: true }).check();
    await test.info().attach("oauth-consent-reconnect", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: `Approve ${clientName}` }).click();

    const code = (await second.callback).searchParams.get("code") ?? "";
    const { tools } = await exchangeAndListTools(request, { clientId: second.clientId, verifier: second.verifier, code });
    expect(tools.status()).toBe(200);

    // One agent, not two, now in both workspaces. Then clean up.
    await page.goto("/settings/agents");
    const cards = page.locator(".mantine-Paper-root").filter({ hasText: clientName });
    await expect(cards).toHaveCount(1, { timeout: FIRST_PAINT_TIMEOUT });
    await expect(cards.getByText(fixture.otherWorkspaceName, { exact: true })).toBeVisible();
    await expect(cards.getByText(fixture.workspaceName, { exact: true })).toBeVisible();
    await cards.getByRole("button", { name: /Delete agent/ }).click();
    await expect(page.getByText(clientName)).toHaveCount(0);
  });
});
