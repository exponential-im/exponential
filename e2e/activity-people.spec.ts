/**
 * The workspace activity page, `/w/<slug>/activity`:
 *  - "Shipped this week" on top, with each teammate's share;
 *  - one chip per teammate, with an agent's work and a GitHub login's pushes
 *    shown under the person behind them, and a checkbox that gives agents
 *    their own chip again;
 *  - a feed under day headings, where a burst on one branch folds into one
 *    entry and a ticket row names and links its ticket.
 *
 * Fixture: `Aria` is the fixture user's Assistant. This spec adds events by
 * Aria and GitHub events under a login the fixture user holds for the run,
 * and removes them afterwards. See dev-docs/AGENT_VISUAL_TESTING.md.
 */
import { test, expect, type Page } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;

const AGENT_EVENT_ID = "e2e-activity-people-agent-event";
const GITHUB_EVENT_ID = "e2e-activity-people-github-event";
const MERGE_EVENT_ID = "e2e-activity-people-merge-event";
const EVENT_IDS = [AGENT_EVENT_ID, GITHUB_EVENT_ID, MERGE_EVENT_ID];
const MERGE_TITLE = "fix: people strip merge by the fixture login";
const BRANCH = "people-strip-branch";
const AGENT_TICKET = "People strip: ticket the agent commented on";
const PUSH_TITLE = "feat: people strip push by the fixture login";
const GITHUB_LOGIN = "e2e-people-strip-login";

let db: PrismaClient;
/** The fixture user's name, read from the database in `beforeAll`. */
let userName = "";
let userFirstName = "";
let loginBeforeRun: string | null = null;

// The second test reads the URL state the checkbox writes; keep them in order.
test.describe.configure({ mode: "default" });

test.beforeAll(async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  db = new Client();
  const workspace = await db.workspace.findUniqueOrThrow({
    where: { slug: fixture.workspaceSlug },
    select: { id: true },
  });
  const user = await db.user.findUniqueOrThrow({
    where: { id: fixture.userId },
    select: { githubLogin: true, name: true },
  });
  userName = user.name ?? "";
  userFirstName = userName.split(" ")[0] ?? "";
  loginBeforeRun = user.githubLogin;
  await db.user.update({
    where: { id: fixture.userId },
    data: { githubLogin: GITHUB_LOGIN },
  });

  await db.workspaceActivityEvent.deleteMany({
    where: { id: { in: EVENT_IDS } },
  });
  const now = Date.now();
  await db.workspaceActivityEvent.createMany({
    data: [
      {
        id: AGENT_EVENT_ID,
        workspaceId: workspace.id,
        userId: fixture.assistantUserId,
        entityType: "ticket_comment",
        entityId: "e2e-activity-people-comment",
        action: "created",
        metadata: { title: AGENT_TICKET },
        createdAt: new Date(now + 2_000),
      },
      {
        id: GITHUB_EVENT_ID,
        workspaceId: workspace.id,
        userId: null,
        entityType: "github_push",
        entityId: "e2e-activity-people-push",
        action: "created",
        metadata: {
          title: PUSH_TITLE,
          author: GITHUB_LOGIN,
          repoFullName: "acme/people-strip",
          branchName: BRANCH,
        },
        createdAt: new Date(now + 1_000),
      },
      {
        id: MERGE_EVENT_ID,
        workspaceId: workspace.id,
        userId: null,
        entityType: "github_pull_request",
        entityId: "acme/people-strip#7",
        action: "completed",
        metadata: {
          title: MERGE_TITLE,
          author: GITHUB_LOGIN,
          repoFullName: "acme/people-strip",
          branchName: BRANCH,
          prNumber: 7,
          prUrl: "https://github.com/acme/people-strip/pull/7",
          merged: true,
        },
        createdAt: new Date(now + 3_000),
      },
    ],
  });
});

test.afterAll(async () => {
  await db.workspaceActivityEvent.deleteMany({
    where: { id: { in: EVENT_IDS } },
  });
  await db.user.update({
    where: { id: fixture.userId },
    data: { githubLogin: loginBeforeRun },
  });
  await db.$disconnect();
});

function chips(page: Page) {
  return page.getByRole("tablist", { name: "Filter by who did it" });
}

function row(page: Page, text: string) {
  return page.locator(".wsa-feed__row", { hasText: text });
}

async function attachScreenshot(page: Page, name: string) {
  const file = test.info().outputPath(`${name}.png`);
  await page.locator(".wsa-card", { has: chips(page) }).screenshot({ path: file });
  await test.info().attach(name, { path: file, contentType: "image/png" });
}

test("an agent's work and a GitHub push show under the person behind them", async ({ page }) => {
  await page.goto(`/w/${fixture.workspaceSlug}/activity`);

  const strip = chips(page);
  await expect(strip.getByRole("tab", { name: "Everyone" })).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: FIRST_PAINT_TIMEOUT },
  );
  await expect(strip.getByRole("tab", { name: new RegExp(`^${userFirstName},`) })).toBeVisible();
  // Agents fold under their owner: no chip of their own.
  await expect(strip.getByRole("tab", { name: new RegExp(`^${fixture.assistantName},`) })).toHaveCount(0);

  // The agent's comment reads as the owner's, with the agent named in the chip.
  const agentRow = row(page, AGENT_TICKET);
  await expect(agentRow.locator(".wsa-feed__actor-link")).toHaveText(userName);
  await expect(agentRow.locator(".wsa-feed__actor")).toContainText(fixture.assistantName);
  // The merge was recorded with a login and no user; the login's holder gets
  // it. The push on the same branch is folded under it, under a day heading.
  const mergeRow = row(page, MERGE_TITLE);
  await expect(mergeRow.locator(".wsa-feed__actor-link")).toHaveText(userName);
  await expect(page.locator(".wsa-feed__day-label").first()).toHaveText("Today");
  await expect(row(page, PUSH_TITLE)).toHaveCount(0);
  await page.getByRole("button", { name: "1 more update on this" }).click();
  await expect(row(page, PUSH_TITLE)).toBeVisible();

  // The merged pull request is what shipped, credited to the same person.
  const shipped = page.getByTestId("shipped-this-week");
  await expect(shipped.getByRole("link", { name: MERGE_TITLE })).toBeVisible();
  await expect(shipped.locator(".wsa-shipped__person", { hasText: userName })).toContainText(
    "1 PR merged",
  );
  await attachScreenshot(page, "everyone");
  await page.screenshot({ path: test.info().outputPath("page.png"), fullPage: true });

  // Picking the person keeps both rows and drops the colleague's.
  await strip.getByRole("tab", { name: new RegExp(`^${userFirstName},`) }).click();
  await page.waitForURL(`**/activity?who=${fixture.userId}`);
  await expect(agentRow).toBeVisible();
  await expect(mergeRow).toBeVisible();
  await expect(page.locator(".wsa-feed__actor-link", { hasText: fixture.colleagueName })).toHaveCount(0);
  await attachScreenshot(page, "one-person");
});

test("\"Show agents separately\" gives each agent its own chip and rows", async ({ page }) => {
  await page.goto(`/w/${fixture.workspaceSlug}/activity`);

  const strip = chips(page);
  await expect(strip.getByRole("tab", { name: "Everyone" })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });
  // The checkbox is driven by the URL, so it flips after the route updates.
  await page.getByLabel("Show agents separately").click();
  await page.waitForURL("**/activity?agents=split");

  const agentChip = strip.getByRole("tab", { name: new RegExp(`^${fixture.assistantName},`) });
  await expect(agentChip).toBeVisible();
  await expect(row(page, AGENT_TICKET).locator(".wsa-feed__actor-link")).toHaveText(
    fixture.assistantName,
  );
  await attachScreenshot(page, "agents-split");

  // The person's own chip no longer includes the agent's work.
  await strip.getByRole("tab", { name: new RegExp(`^${userFirstName},`) }).click();
  await expect(row(page, MERGE_TITLE)).toBeVisible();
  await expect(row(page, AGENT_TICKET)).toHaveCount(0);

  await agentChip.click();
  await expect(row(page, AGENT_TICKET)).toBeVisible();
  await expect(row(page, MERGE_TITLE)).toHaveCount(0);
});
