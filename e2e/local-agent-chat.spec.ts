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
  // A conversation has one turn at a time.
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: FIRST_PAINT_TIMEOUT });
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
  await expect(drawer.getByTestId("chat-brain")).toHaveText("On this Mac · Sonnet", {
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
  await expect(drawer.getByTestId("chat-brain")).toHaveText("Read-only");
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

test("a conversation has one turn at a time, and its answer goes into no other conversation", async ({ page }) => {
  await installLocalAgentShell(page, { keyId, deviceName: DEVICE, pace: 1500 });
  const drawer = await openDrawer(page);
  await say(page, "Which capital is on the Seine?");
  await expect.poll(async () => (await turnsAskedOf(page)).length, { timeout: FIRST_PAINT_TIMEOUT }).toBe(1);

  // A second message waits in the composer.
  const composer = page.getByPlaceholder("Ask anything");
  await composer.fill("And on the Thames?");
  await composer.press("Enter");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await expect(composer).toHaveValue("And on the Thames?");

  // The turn ends while another conversation is open.
  const [turn] = await turnsAskedOf(page);
  await drawer.getByRole("button", { name: "New thread" }).click();
  const stored = () => db.aiInteractionHistory.count({ where: { conversationId: turn!.conversationId } });
  await expect.poll(stored, { timeout: 20_000 }).toBe(1);
  await expect(drawer.getByText(/Paris/)).toHaveCount(0);
  expect(await turnsAskedOf(page)).toHaveLength(1);

  await say(page, "Hello");
  await expect.poll(async () => (await turnsAskedOf(page)).length).toBe(2);
  expect((await turnsAskedOf(page))[1]).toMatchObject({ message: "Hello", history: [] });

  // It is in its own conversation.
  await drawer.getByRole("button", { name: "History" }).click();
  await page.getByRole("menuitem", { name: /on the Seine/ }).click();
  await expect(drawer.getByText(/Paris/)).toBeVisible();
});

/** Have a hosted turn in a browser. */
async function askInBrowser(page: Page) {
  await page.route("**/api/chat/stream", (route) =>
    route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "Hosted answer." }),
  );
  const drawer = await openDrawer(page);
  await say(page, "Asked in a browser");
  await expect(drawer.getByText("Hosted answer.")).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  return drawer;
}

/** The Mac goes on with the conversation that is open, and the person comes back to this window. */
async function goOnElsewhere(page: Page) {
  const openConversation = await page.evaluate(() => sessionStorage.getItem("agent-chat-conversation-id"));
  await db.aiInteractionHistory.create({
    data: {
      conversationId: openConversation,
      platform: "local-agent",
      sourceId: `${keyId}:session`,
      systemUserId: userId,
      userMessage: "Asked on the Mac",
      aiResponse: "Answered on the Mac",
    },
  });
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
}

test("a conversation that is open becomes read-only when a device goes on with it", async ({ page }) => {
  const drawer = await askInBrowser(page);
  await goOnElsewhere(page);
  await expect(drawer.getByText(`Continue on ${DEVICE}`)).toBeVisible();
  await expect(page.getByPlaceholder("Ask anything")).toHaveCount(0);
});

/** Microphones that the page can open. Returns the state of each one it opened. */
async function installMicrophones(page: Page) {
  await page.addInitScript(() => {
    const mics: MediaStream[] = [];
    Object.assign(window, { __MICS__: mics });
    navigator.mediaDevices.getUserMedia = async () => {
      const { stream } = new AudioContext().createMediaStreamDestination();
      mics.push(stream);
      return stream;
    };
  });
  // The voice session stays connecting; no audio leaves the test.
  await page.route(/\/api\/trpc\/.*voice\.createSession/, () => undefined);
  await page.route(/\/api\/trpc\/.*tools\.transcribe/, (route) => route.abort());
  return () =>
    page.evaluate(() =>
      (window as unknown as { __MICS__: MediaStream[] }).__MICS__.map((mic) => mic.getTracks()[0]?.readyState),
    );
}

/** Turn on dictation and voice. */
async function listen(page: Page) {
  await page.getByTitle("Dictate — fill the message box").click({ timeout: FIRST_PAINT_TIMEOUT });
  await page.getByRole("button", { name: "Toggle voice mode" }).click();
  await expect(page.getByLabel("Microphone is live")).toBeVisible();
}

test.describe("microphones", () => {
  test.skip(() => !process.env.OPENAI_API_KEY, "voice and dictation need an OpenAI key on the server");

  test("a conversation that becomes read-only stops listening", async ({ page }) => {
    const mics = await installMicrophones(page);
    const drawer = await askInBrowser(page);
    await listen(page);
    expect(await mics()).toEqual(["live", "live"]);

    await goOnElsewhere(page);
    await expect(drawer.getByText(`Continue on ${DEVICE}`)).toBeVisible();
    await expect.poll(mics).toEqual(["ended", "ended"]);
  });

  test("a closed drawer stops listening", async ({ page }) => {
    const mics = await installMicrophones(page);
    const drawer = await openDrawer(page);
    await listen(page);
    expect(await mics()).toEqual(["live", "live"]);

    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(mics).toEqual(["ended", "ended"]);
  });

  test("the full-page chat listens until the drawer covers it", async ({ page }) => {
    const mics = await installMicrophones(page);
    await page.goto(`/w/${fixture.workspaceSlug}/agent`);
    await listen(page);
    // Long enough for an effect that would stop them to run.
    await page.waitForTimeout(500);
    expect(await mics()).toEqual(["live", "live"]);

    await page.getByRole("button", { name: "Open Zoe" }).click();
    await expect.poll(mics).toEqual(["ended", "ended"]);
  });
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
  await expect(drawer.getByTestId("chat-brain")).toHaveText("Hosted · Mac unavailable", {
    timeout: FIRST_PAINT_TIMEOUT,
  });
  await drawer.getByTestId("chat-brain").hover();
  await expect(page.getByRole("tooltip")).toContainText("not one of your Assistant's keys");
  await expect(page.getByRole("tooltip")).toHaveCSS("opacity", "1");
  await attach(page, "hosted-instead");
  // The narrow drawer keeps the first word and the colour.
  await drawer.getByRole("button", { name: "Size S" }).click();
  await expect(drawer.getByTestId("chat-brain")).toHaveText("Hosted");
  await attach(page, "hosted-instead-narrow");
  await drawer.getByRole("button", { name: "Size M" }).click();
  await say(page, "Hello");

  await expect(drawer.getByText("Hosted answer.")).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  expect(await turnsAskedOf(page)).toEqual([]);
  await attach(page, "hosted-turn");
});

test("wiki chat runs on this device when the person picks that, and is not stored", async ({ page }) => {
  // Also for an Assistant that is hosted: who answers wiki chat is its own choice.
  await db.externalAgent.update({ where: { id: agentId }, data: { executor: "MASTRA" } });
  await installLocalAgentShell(page, { keyId, deviceName: DEVICE, hasWiki: true });
  const storedBefore = await db.aiInteractionHistory.count({ where: { systemUserId: userId } });

  const drawer = await openDrawer(page);
  await drawer.getByRole("button", { name: "Change agent" }).click();
  const picker = page.getByRole("menuitem", { name: /Local wiki/ });
  await expect(picker).toHaveText([/Local wiki$/, new RegExp(`Local wiki with ${FAKE_CLI_NAME}$`)], {
    timeout: FIRST_PAINT_TIMEOUT,
  });
  await attach(page, "wiki-picker");

  // Hosted stays the first choice.
  await picker.first().click();
  await expect(drawer.getByTestId("chat-brain")).toHaveText("Hosted");
  await drawer.getByRole("button", { name: "Change agent" }).click();
  await picker.last().click();
  await expect(drawer.getByTestId("chat-brain")).toHaveText("On this Mac · Sonnet");

  await say(page, "What is the capital of France?");
  await expect(drawer.getByText("The capital of France is Paris.")).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await attach(page, "wiki-turn");
  await say(page, "Thank you");
  await expect.poll(async () => (await turnsAskedOf(page)).length).toBe(2);

  const [first, second] = await turnsAskedOf(page);
  expect(first).toMatchObject({ talkingTo: "wiki", message: "What is the capital of France?", model: "sonnet" });
  expect(first?.systemPrompt).toContain("You are the librarian");
  // No session keeps this conversation, so each turn tells all of it.
  expect(second?.history.map(({ role, known }) => ({ role, known }))).toEqual([
    { role: "user", known: false },
    { role: "assistant", known: false },
  ]);
  expect(await db.aiInteractionHistory.count({ where: { systemUserId: userId } })).toBe(storedBefore);

  // The answers quote the wiki, so a hosted agent is not told them.
  let sent: unknown;
  await page.route("**/api/chat/stream", (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", body: "Hosted answer." });
  });
  await drawer.getByRole("button", { name: "Change agent" }).click();
  await page.getByRole("menuitem", { name: "Pip" }).click();
  await say(page, "What next?");
  await expect(drawer.getByText("Hosted answer.")).toBeVisible();
  expect(JSON.stringify(sent)).toContain("What next?");
  expect(JSON.stringify(sent)).not.toMatch(/France|Paris/);
});

test("the full-page chat is answered on this device too", async ({ page }) => {
  await installLocalAgentShell(page, { keyId, deviceName: DEVICE });

  await page.goto(`/w/${fixture.workspaceSlug}/agent`);
  await expect(page.getByRole("button", { name: /Active agent/ }).getByTestId("chat-brain")).toHaveText("On this Mac · Sonnet", {
    timeout: FIRST_PAINT_TIMEOUT,
  });
  await say(page, "What is the capital of France?");
  await expect(page.getByText("The capital of France is Paris.")).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await attach(page, "full-page");
  expect((await turnsAskedOf(page))[0]).toMatchObject({ talkingTo: "assistant" });
});
