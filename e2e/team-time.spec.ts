/**
 * Team time, `/w/<slug>/time` and `/w/<slug>/time/<person>`:
 *  - the sidebar offers "Team time" to the fixture user, an owner;
 *  - the overview totals the team and lists each person who logged time,
 *    largest first, with their own `/time` number for this workspace;
 *  - a person's row opens their time, reached by Person page handle, on the
 *    overview's range, and read-only: no Confirm day, no entry to open.
 *
 * Fixture: this spec adds a teammate (a workspace member with a handle), an
 * Action in the fixture workspace, and time on it for both people today, and
 * removes all of it afterwards. See dev-docs/AGENT_VISUAL_TESTING.md.
 */
import { test, expect } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;

const TEAMMATE_ID = "e2e-team-time-teammate";
const TEAMMATE_NAME = "Tess Teammate";
const TEAMMATE_HANDLE = "e2e-tess";
const ACTION_ID = "e2e-team-time-action";
const ACTION_NAME = "Team time e2e work";
const ENTRY_IDS = ["e2e-team-time-own", "e2e-team-time-tess-1", "e2e-team-time-tess-2"];

let db: PrismaClient;

// One worker: the tests share the rows `beforeAll` seeds, and a second
// worker's `beforeAll` would delete them mid-run.
test.describe.configure({ mode: "serial" });

/**
 * One instant for the whole run: the seeded entries and the browser's clock
 * both come from it, so a run that crosses midnight (or Sunday into Monday)
 * can't leave the seed outside the overview's "This week".
 */
const RUN_DAY = new Date();

/** The run's day at `h:m`, local time. */
function today(h: number, m = 0): Date {
  const d = new Date(RUN_DAY);
  d.setHours(h, m, 0, 0);
  return d;
}

async function cleanUp(): Promise<void> {
  // By literal ids only: never a filter built from a value that could be undefined.
  await db.timeEntry.deleteMany({ where: { id: { in: ENTRY_IDS } } });
  await db.action.deleteMany({ where: { id: ACTION_ID } });
  await db.workspaceUser.deleteMany({ where: { userId: TEAMMATE_ID } });
  await db.user.deleteMany({ where: { id: TEAMMATE_ID } });
}

test.beforeAll(async () => {
  const { PrismaClient: Client } = await import("@prisma/client");
  db = new Client();
  await cleanUp();
  const workspace = await db.workspace.findUniqueOrThrow({
    where: { slug: fixture.workspaceSlug },
    select: { id: true },
  });

  await db.user.create({
    data: { id: TEAMMATE_ID, name: TEAMMATE_NAME, handle: TEAMMATE_HANDLE, email: "e2e-tess@team-time.test" },
  });
  await db.workspaceUser.create({
    data: { userId: TEAMMATE_ID, workspaceId: workspace.id, role: "member" },
  });
  await db.action.create({
    data: { id: ACTION_ID, name: ACTION_NAME, createdById: fixture.userId, workspaceId: workspace.id },
  });
  const entry = (id: string, userId: string, start: Date, end: Date, status: "CONFIRMED" | "PROPOSED") => ({
    id,
    userId,
    actionId: ACTION_ID,
    workspaceId: workspace.id,
    startedAt: start,
    endedAt: end,
    source: "manual",
    status,
  });
  await db.timeEntry.createMany({
    data: [
      entry(ENTRY_IDS[0]!, fixture.userId, today(9), today(10), "CONFIRMED"),
      entry(ENTRY_IDS[1]!, TEAMMATE_ID, today(9), today(11), "CONFIRMED"),
      entry(ENTRY_IDS[2]!, TEAMMATE_ID, today(13), today(13, 30), "PROPOSED"),
    ],
  });
});

// Late on the run's day: after every seeded entry, still the same day and week.
// Fakes Date only; timers keep running.
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(today(23));
});

test.afterAll(async () => {
  await cleanUp();
  await db.$disconnect();
});

test("an owner gets Team time in the sidebar", async ({ page }) => {
  await page.goto(`/w/${fixture.workspaceSlug}/projects`);
  await expect(page.getByRole("link", { name: "Team time" })).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
});

test("the overview lists each person with their time, largest first", async ({ page }) => {
  await page.goto(`/w/${fixture.workspaceSlug}/time`);
  await expect(page.getByRole("heading", { name: "Team time" })).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

  const rows = page.getByTestId("workspace-time-person");
  await expect(rows.first()).toContainText(TEAMMATE_NAME, { timeout: FIRST_PAINT_TIMEOUT });
  // 2h confirmed + 30m proposed: the number their own /time shows.
  await expect(rows.first()).toContainText("2h 30m");
  await expect(rows.first()).toContainText("1 day to confirm");
  await expect(rows.first()).toHaveAttribute("href", new RegExp(`/time/${TEAMMATE_HANDLE}\\?from=`));

  await page.screenshot({ path: test.info().outputPath("team-time-overview.png") });
});

test("a person's page is their time here, read-only", async ({ page }) => {
  await page.goto(`/w/${fixture.workspaceSlug}/time`);
  await page
    .getByTestId("workspace-time-person")
    .filter({ hasText: TEAMMATE_NAME })
    .click({ timeout: FIRST_PAINT_TIMEOUT });

  await expect(page).toHaveURL(new RegExp(`/w/${fixture.workspaceSlug}/time/${TEAMMATE_HANDLE}`));
  await expect(page.getByTestId("time-subject-name")).toHaveText(TEAMMATE_NAME, { timeout: FIRST_PAINT_TIMEOUT });
  await expect(page.getByText(ACTION_NAME).first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(page.getByText("Auto-confirm")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("team-time-person-week.png") });

  await page.getByText("Day", { exact: true }).click();
  await expect(page.getByTestId("attention-hours")).not.toHaveText("…", { timeout: FIRST_PAINT_TIMEOUT });
  await expect(page.getByTestId("confirm-day")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("team-time-person-day.png") });
});

test("a stranger's handle finds nobody", async ({ page }) => {
  await page.goto(`/w/${fixture.workspaceSlug}/time/nobody-by-this-handle`);
  await expect(page.getByTestId("time-subject-error")).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
});
