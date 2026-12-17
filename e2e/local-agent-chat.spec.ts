/**
 * The chat drawer when the Assistant runs on this device (ADR-0091).
 *
 * The desktop shell is a stand-in (`local-agent-shell.ts`); the page, the tRPC
 * procedures and the database are real. The person is this spec's own, because
 * the shared fixture's Assistant must stay hosted for the other specs.
 *
 * See dev-docs/AGENT_VISUAL_TESTING.md.
 */
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { loadDevEnvOrThrow } from "../scripts/dev-fixture/env";
import { loadFixture } from "./fixture-data";
import { FAKE_CLI_NAME, installLocalAgentShell, turnsAskedOf } from "./local-agent-shell";

const fixture = loadFixture();
/** The conversation the first test has, for the tests that open it elsewhere. */
let conversationId: string;
/** First hit on a `next dev` route pays the compile cost. */
const FIRST_PAINT_TIMEOUT = 60_000;

const EMAIL = "local-agent-chat@exponential.test";
const DEVICE = "Test Mac";
let db: PrismaClient;
let userId: string;
let agentId: string;
let shadowUserId: string;
let keyId: string;

async function removePerson() {
  const person = await db.user.findUnique({ where: { email: EMAIL }, select: { id: true } });
  if (!person) return;
  const agents = await db.externalAgent.findMany({
    where: { ownerId: person.id },
    select: { id: true, shadowUserId: true },
  });
  await db.aiInteractionHistory.deleteMany({ where: { systemUserId: person.id } });
  await db.assistant.deleteMany({ where: { createdById: person.id } });
  await db.externalAgent.deleteMany({ where: { id: { in: agents.map((agent) => agent.id) } } });
  await db.user.deleteMany({ where: { id: { in: [person.id, ...agents.map((agent) => agent.shadowUserId)] } } });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  loadDevEnvOrThrow();
  db = new PrismaClient();
  const { createAssistantPrincipal } = await import("../src/server/services/assistant/principal");
  const { memberGrant } = await import("../src/server/services/externalAgentAccess");
  await removePerson();

  const workspace = await db.workspace.findUniqueOrThrow({
    where: { slug: fixture.workspaceSlug },
    select: { id: true },
  });
  const person = await db.user.create({
    data: {
      email: EMAIL,
      name: "Local Agent Tester",
      onboardingCompletedAt: new Date(),
      defaultWorkspaceId: workspace.id,
    },
  });
  userId = person.id;
  await db.workspaceUser.create({ data: { userId, workspaceId: workspace.id, role: "member" } });
  const principal = await createAssistantPrincipal(db, { name: "Pip", ownerId: userId });
  agentId = principal.externalAgentId;
  shadowUserId = principal.shadowUserId;
  await memberGrant(db, shadowUserId, workspace.id);
  await db.assistant.create({
    data: { name: "Pip", personality: "Pip is brief.", createdById: userId, externalAgentId: agentId },
  });
  const key = await db.externalAgentKey.create({
    data: { agentId, name: DEVICE, keyHash: `e2e-${agentId}`, keyPrefix: "exp_agent_e2e" },
  });
  keyId = key.id;
});

test.beforeEach(async ({ context }) => {
  await db.externalAgent.update({ where: { id: agentId }, data: { executor: "LOCAL_CLI", localModel: "sonnet" } });
  await signIn(context);
});

test.afterAll(async () => {
  await removePerson();
  await db.$disconnect();
});

async function signIn(context: BrowserContext) {
  const { mintSessionCookie } = await import("../scripts/dev-fixture/session");
  const session = await mintSessionCookie(db, { email: EMAIL });
  await context.clearCookies();
  await context.addCookies([
    { name: session.cookieName, value: session.cookieValue, domain: "localhost", path: "/", httpOnly: true },
  ]);
}

async function openDrawer(page: Page) {
  await page.goto(`/w/${fixture.workspaceSlug}/projects`);
  await page.getByRole("button", { name: "Open Zoe" }).click({ timeout: FIRST_PAINT_TIMEOUT });
  return page.getByRole("dialog", { name: "Zoe assistant" });
}

async function say(page: Page, message: string) {
  const composer = page.getByPlaceholder("Ask anything");
  await composer.fill(message);
  await composer.press("Enter");
}

async function attach(page: Page, name: string) {
  const path = `e2e/.results/local-agent-${name}.png`;
  await page.screenshot({ path });
  await test.info().attach(name, { path, contentType: "image/png" });
}

test("a turn is answered on this device, and the header says so", async ({ page }) => {
  await installLocalAgentShell(page, { keyId, deviceName: DEVICE, sessions: ["mcpToolCall"] });
  let hostedTurns = 0;
  await page.route("**/api/chat/stream", (route) => {
    hostedTurns += 1;
    return route.abort();
  });

  const drawer = await openDrawer(page);
  await expect(drawer.getByTestId("zoe-brain")).toHaveText(`${FAKE_CLI_NAME} on ${DEVICE} ·`, {
    timeout: FIRST_PAINT_TIMEOUT,
  });
  await say(page, "Add a comment to the action");

  await expect(drawer.getByText(/Added one comment to the action/)).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(drawer.getByRole("button", { name: /Add comments|Used 1 tool/ })).toBeVisible();
  await attach(page, "local-turn");

  expect(hostedTurns).toBe(0);
  const [turn] = await turnsAskedOf(page);
  expect(turn).toMatchObject({ message: "Add a comment to the action", history: [], model: "sonnet" });
  // The trusted part of the prompt comes from the server, as for a hosted turn.
  expect(turn?.systemPrompt).toContain("Pip is brief.");
  expect(turn?.systemPrompt).toContain(fixture.workspaceName);

  // The next turn marks what the CLI's session already holds.
  await say(page, "Thank you");
  await expect.poll(async () => (await turnsAskedOf(page)).length).toBe(2);
  const [first, second] = await turnsAskedOf(page);
  expect(second?.conversationId).toBe(first?.conversationId);
  conversationId = first!.conversationId;
  expect(second?.history.map(({ role, known }) => ({ role, known }))).toEqual([
    { role: "user", known: true },
    { role: "assistant", known: true },
  ]);

  // Both turns are stored, with the device and the CLI's session.
  const rows = () =>
    db.aiInteractionHistory.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" } });
  await expect.poll(async () => (await rows()).length).toBe(2);
  const [stored] = await rows();
  expect(stored).toMatchObject({
    platform: "local-agent",
    systemUserId: userId,
    userMessage: "Add a comment to the action",
    agentName: "Pip",
    toolsUsed: ["add_comments"],
    hadError: false,
  });
  expect(stored?.sourceId).toMatch(new RegExp(`^${keyId}:[0-9a-f-]+$`));
  expect(stored?.aiResponse).toContain("Added one comment to the action");
});

/** Open the stored conversation from the drawer's history. */
async function openStoredConversation(page: Page) {
  const drawer = await openDrawer(page);
  await drawer.getByRole("button", { name: "History" }).click();
  await page.getByRole("menuitem", { name: /Add a comment to the action/ }).click();
  await expect(drawer.getByText(/Added one comment to the action/).first()).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });
  return drawer;
}

test("another device shows the conversation read-only", async ({ page }) => {
  // A browser: no desktop shell at all.
  const drawer = await openStoredConversation(page);
  await expect(drawer.getByText(`Continue on ${DEVICE}`)).toBeVisible();
  await expect(drawer.getByTestId("zoe-brain")).toHaveText("Read-only ·");
  await expect(page.getByPlaceholder("Ask anything")).toHaveCount(0);
  await attach(page, "read-only");

  // A new thread starts as usual.
  await drawer.getByRole("note").getByRole("button", { name: "New thread" }).click();
  await expect(page.getByPlaceholder("Ask anything")).toBeVisible();
  await expect(drawer.getByText(`Continue on ${DEVICE}`)).toHaveCount(0);
});

test("the device that has the conversation goes on with it, also under a new key", async ({ page }) => {
  // Set up again since: this device has the session, and the key is another one.
  const key = await db.externalAgentKey.create({
    data: { agentId, name: DEVICE, keyHash: `e2e-again-${agentId}`, keyPrefix: "exp_agent_e2e" },
  });
  await installLocalAgentShell(page, { keyId: key.id, deviceName: DEVICE, holds: [conversationId] });

  await openStoredConversation(page);
  await say(page, "Go on");
  await expect.poll(async () => (await turnsAskedOf(page)).length).toBe(1);
  const [turn] = await turnsAskedOf(page);
  expect(turn?.conversationId).toBe(conversationId);
  expect(turn?.history).toHaveLength(4);
  expect(turn?.history.every(({ known }) => known)).toBe(true);
});

test("what the CLI says went wrong is shown, and nothing is sent to the hosted agent", async ({ page }) => {
  await installLocalAgentShell(page, { keyId, sessions: ["modelRefused"] });
  let hostedTurns = 0;
  await page.route("**/api/chat/stream", (route) => {
    hostedTurns += 1;
    return route.abort();
  });

  const drawer = await openDrawer(page);
  await say(page, "Hello");

  await expect(drawer.getByText(/The agent on this device/)).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(drawer.getByText(/Check the Model field/)).toBeVisible();
  await attach(page, "local-failure");
  expect(hostedTurns).toBe(0);
});

test("every other case is hosted, and the header says so", async ({ page }) => {
  // The CLI is ready, but the key on this device belongs to another Assistant.
  await installLocalAgentShell(page, { keyId: "somebody-elses-key" });
  await page.route("**/api/chat/stream", (route) =>
    route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "Hosted answer." }),
  );

  const drawer = await openDrawer(page);
  await expect(drawer.getByTestId("zoe-brain")).toHaveText("Hosted ·", { timeout: FIRST_PAINT_TIMEOUT });
  await say(page, "Hello");

  await expect(drawer.getByText("Hosted answer.")).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  expect(await turnsAskedOf(page)).toEqual([]);
  await attach(page, "hosted-turn");
});
