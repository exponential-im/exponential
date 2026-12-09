/**
 * The Metrics page's Bug flow section (ticket ruby.gust): the open-bug
 * headline and the opened / closed per week chart, the empty state, and that
 * the section honours the machine-filed switch.
 *
 * Also the label picker (ticket cool.heron): the pick narrows the section,
 * lives in the URL, and the label's creation date is shown.
 *
 * The fixture seeds no BUG tickets, so this spec makes its own and removes
 * them by id afterwards.
 */
import { test, expect, type Page } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { loadDevEnvOrThrow } from "../scripts/dev-fixture/env";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;
const DAY = 86_400_000;
const CLOSED = ["DONE", "DEPLOYED", "ARCHIVED"] as const;

let db: PrismaClient;
let workspaceId: string;
let errolId: string;
const created: string[] = [];
const createdTags: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  loadDevEnvOrThrow();
  const { PrismaClient: Client } = await import("@prisma/client");
  db = new Client();
  workspaceId = (
    await db.workspace.findUniqueOrThrow({ where: { slug: fixture.workspaceSlug }, select: { id: true } })
  ).id;
  // Errol as the app resolves it (src/server/services/sentry/errol.ts).
  const email = process.env.SENTRY_BOT_EMAIL ?? "errol@bots.exponential.im";
  errolId = (
    await db.user.upsert({ where: { email }, create: { email, name: "Errol" }, update: {}, select: { id: true } })
  ).id;
});

test.afterAll(async () => {
  if (created.length) await db.ticket.deleteMany({ where: { id: { in: created } } });
  if (createdTags.length) await db.tag.deleteMany({ where: { id: { in: createdTags } } });
  await db.$disconnect();
});

const openBugs = (opts: { withMachineFiled: boolean }) =>
  db.ticket.count({
    where: {
      product: { workspaceId },
      type: "BUG",
      status: { notIn: [...CLOSED] },
      ...(opts.withMachineFiled ? {} : { createdById: { not: errolId } }),
    },
  });

async function openMetrics(page: Page, query = "") {
  await page.goto(`/w/${fixture.workspaceSlug}/metrics${query}`);
  const section = page.getByTestId("bug-flow");
  await expect(section).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  return section;
}

test("shows an empty state when the workspace has no bugs", async ({ page }) => {
  const bugs = await db.ticket.count({ where: { product: { workspaceId }, type: "BUG" } });
  test.skip(bugs > 0, "the local fixture workspace already holds BUG tickets");

  const section = await openMetrics(page, "?machine=include");
  await expect(section.getByText("No bugs to show")).toBeVisible();
  await expect(section.getByText("This workspace has no ticket of type Bug yet.")).toBeVisible();
});

test("shows open bugs and opened vs closed per week, below Delivery flow, and honours the machine-filed switch", async ({ page }) => {
  const product = await db.product.findFirstOrThrow({
    where: { workspaceId },
    select: { id: true, tickets: { take: 1, select: { createdById: true } } },
  });
  const personId = product.tickets[0]!.createdById;
  const now = Date.now();
  const RUN = now.toString(36);
  const specs = [
    { status: "BACKLOG", createdById: personId, ageDays: 2 },
    { status: "IN_PROGRESS", createdById: personId, ageDays: 20 },
    { status: "DONE", createdById: personId, ageDays: 30, closedDaysAgo: 9 },
    { status: "ARCHIVED", createdById: personId, ageDays: 40, closedDaysAgo: 16 },
    // Machine-filed: left out while the switch is on.
    { status: "BACKLOG", createdById: errolId, ageDays: 3 },
  ] as const;
  for (const [i, spec] of specs.entries()) {
    const closedAt = "closedDaysAgo" in spec ? new Date(now - spec.closedDaysAgo * DAY) : null;
    const ticket = await db.ticket.create({
      data: {
        productId: product.id,
        number: 900_000 + (now % 90_000) + i,
        title: `Bug flow e2e ${RUN} ${i}`,
        type: "BUG",
        status: spec.status,
        createdById: spec.createdById,
        createdAt: new Date(now - spec.ageDays * DAY),
        completedAt: closedAt,
      },
      select: { id: true },
    });
    created.push(ticket.id);
  }

  const human = await openBugs({ withMachineFiled: false });
  const all = await openBugs({ withMachineFiled: true });
  expect(all).toBe(human + 1);

  const section = await openMetrics(page);
  await expect(section.getByText("Open bugs", { exact: true })).toBeVisible();
  await expect(section.getByText("open now")).toBeVisible();
  await expect(section.getByText(String(human), { exact: true }).first()).toBeVisible();
  await expect(section.getByText("Opened and closed per week")).toBeVisible();
  await expect(section.getByTestId("bug-flow-change")).toBeVisible();
  await expect(section.getByText(/against 4 weeks ago/)).toBeVisible();
  await expect(section.getByTestId("bug-flow-open-line")).toContainText("Open bugs at the end of each week");
  await expect(section.getByTestId("bug-flow-fix-share")).toContainText("Bugs fixed within 7 days, by the week they were opened");
  await expect(section.getByText(/left out: their bugs are not all 7 days old yet/)).toBeVisible();
  await expect(section.getByText("tickets of type Bug that a person filed")).toBeVisible();
  // No status event was written for the closed bugs, and the section says so.
  await expect(section.getByText(/no status event/)).toBeVisible();

  // Below Delivery flow, above Where the work goes.
  const y = async (text: string) =>
    (await page.getByText(text, { exact: true }).first().boundingBox())!.y;
  expect(await y("Delivery flow")).toBeLessThan(await y("Bug flow"));
  expect(await y("Bug flow")).toBeLessThan(await y("Where the work goes"));

  await test.info().attach("metrics-bug-flow", {
    body: await section.screenshot(),
    contentType: "image/png",
  });

  // Switch off: the machine-filed bug is counted.
  await page.getByText("Leave out machine-filed tickets").click();
  await expect(page).toHaveURL(/[?&]machine=include/);
  await expect(section.getByText("every ticket of type Bug")).toBeVisible();
  await expect(section.getByText(String(all), { exact: true }).first()).toBeVisible();
});

test("narrows the section to one label, keeps the pick in the URL, and shows the label's creation date", async ({ page }) => {
  test.skip(created.length < 2, "needs the bugs the previous test seeds");
  const RUN = Date.now().toString(36);
  const tag = await db.tag.create({
    data: {
      name: `bug-flow-e2e-${RUN}`,
      slug: `bug-flow-e2e-${RUN}`,
      color: "avatar-red",
      workspaceId,
      createdAt: new Date(Date.now() - 20 * DAY),
    },
    select: { id: true, name: true },
  });
  createdTags.push(tag.id);
  // The first two seeded bugs are open and filed by a person.
  await db.ticketTag.createMany({
    data: created.slice(0, 2).map((ticketId) => ({ ticketId, tagId: tag.id })),
  });

  const section = await openMetrics(page, `?bugLabel=${tag.id}`);
  await expect(section.getByText(`labelled ${tag.name}`)).toBeVisible();
  await expect(section.getByTestId("bug-flow-label")).toHaveValue(tag.name);
  await expect(section.getByTestId("bug-flow-label-note")).toContainText(`The label ${tag.name} was created on`);
  await expect(section.getByText("2", { exact: true }).first()).toBeVisible();
  // Opened/closed, open bugs per week and the 7-day share all shade the weeks before the label.
  await expect(section.getByText("Before the label")).toHaveCount(3);

  await test.info().attach("metrics-bug-flow-label", {
    body: await section.screenshot(),
    contentType: "image/png",
  });

  // Back to all bugs: the param goes and the note with it.
  await section.getByTestId("bug-flow-label").click();
  await page.getByRole("option", { name: "All bugs" }).click();
  await expect(page).not.toHaveURL(/bugLabel=/);
  await expect(section.getByTestId("bug-flow-label-note")).toHaveCount(0);
  // A label older than the window: the date shows, but no shading and no promise of it.
  await db.tag.update({ where: { id: tag.id }, data: { createdAt: new Date(Date.now() - 200 * DAY) } });
  const old = await openMetrics(page, `?bugLabel=${tag.id}`);
  await expect(old.getByTestId("bug-flow-label-note")).toContainText("before the last 12 weeks");
  await expect(old.getByTestId("bug-flow-label-note")).not.toContainText("shaded");
  await expect(old.getByText("Before the label")).toHaveCount(0);

  // A cut link and a stale label both fall back to all bugs, and the picker says so.
  for (const query of ["?bugLabel=", "?bugLabel=no-such-label"]) {
    const fallback = await openMetrics(page, query);
    await expect(fallback.getByText("Open bugs", { exact: true })).toBeVisible();
    await expect(fallback.getByTestId("bug-flow-label")).toHaveValue("All bugs");
    await expect(fallback.getByTestId("bug-flow-label-note")).toHaveCount(0);
  }
});
