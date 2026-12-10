/**
 * The Status card on a Project's Overview tab, and the header's Progress
 * figure, on the seeded "Status card fixture" project: two Actions completed
 * today, three open ones (overdue, dated, undated) and a cancelled one.
 *
 * Runs authenticated via the storageState minted in global-setup. See
 * dev-docs/AGENT_VISUAL_TESTING.md.
 */
import { test, expect } from "@playwright/test";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();

/** First hit on a `next dev` route pays the compile cost. */
const FIRST_PAINT_TIMEOUT = 90_000;

test("shows what was done today and what is next, with the log behind a toggle", async ({ page }) => {
  const { doneToday, next, cancelled } = fixture.statusActionNames;
  await page.goto(fixture.statusProjectUrl);

  const card = page.locator("section", { hasText: "Done today" });
  await expect(card).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

  // Done today: both completed Actions, newest first; the cancelled one is not there.
  for (const name of doneToday) await expect(card.getByText(name)).toBeVisible();
  await expect(card.getByText(cancelled)).toHaveCount(0);

  // Next: overdue, then dated, then undated.
  const text = (await card.innerText()).replace(/\s+/g, " ");
  const positions = [...doneToday, ...next].map((name) => text.indexOf(name));
  expect(positions.every((p) => p >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  await expect(card.getByText(/Overdue ·/)).toBeVisible();
  await expect(card.getByText("No due date")).toBeVisible();

  // The day's other change to a completed Action collapses under it.
  await expect(card.getByText("rescheduled it", { exact: false })).toHaveCount(0);
  await card.getByRole("button", { name: "1 more update" }).click();
  await expect(card.getByText("rescheduled it", { exact: false })).toBeVisible();

  // The full log is one click away.
  await expect(card.getByText("moved", { exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Show all activity" }).click();
  await expect(card.getByText("moved", { exact: true })).toBeVisible();

  await page.screenshot({ path: "e2e/.results/project-status-card.png", fullPage: true });
});

test("header Progress is counted from the Actions, not the stored field", async ({ page }) => {
  await page.goto(fixture.statusProjectUrl);
  // 2 completed of 5 that count (the cancelled Action is left out).
  await expect(page.getByText("2 of 5")).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(page.getByText("40%")).toBeVisible();
});

test("posts a Project update and shows it at the top of the Status card", async ({ page }) => {
  await page.goto(fixture.statusProjectUrl);
  const card = page.locator("section", { hasText: "Done today" });
  await expect(card).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  // The seed clears the project's updates, so the card starts empty.
  await expect(card.getByText("No update posted yet.", { exact: false })).toBeVisible();

  await card.getByRole("button", { name: "Post an update" }).click();
  await card.locator("label", { hasText: "At risk" }).click();
  await card.getByRole("textbox").fill("Waiting on the partner's written yes.");
  await card.getByRole("button", { name: "Post update" }).click();

  await expect(card.getByText("Waiting on the partner's written yes.")).toBeVisible();
  await expect(card.getByText("At risk")).toBeVisible();
  await expect(card.getByText("No update posted yet.", { exact: false })).toHaveCount(0);

  await page.screenshot({ path: "e2e/.results/project-status-update.png", fullPage: true });
});
