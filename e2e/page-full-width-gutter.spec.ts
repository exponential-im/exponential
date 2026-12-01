/**
 * Full width pages keep a side gutter, the way Notion's full width does.
 *
 * The reading column used to drop to a flat 24px inset in full width, so on a
 * desktop the title and body ran almost into the sidebar. Full width now steps
 * the gutter up with the window: 24px on a phone, 48px from `sm`, 96px from `lg`.
 */
import { test, expect, type Page } from "@playwright/test";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;

async function columnPadding(page: Page) {
  const column = page.locator('[data-print="column"]');
  await expect(column).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  return column.evaluate((el) => {
    const style = getComputedStyle(el);
    return { left: style.paddingLeft, right: style.paddingRight };
  });
}

async function openWithFullWidth(page: Page, fullWidth: boolean) {
  await page.addInitScript((value) => {
    window.localStorage.setItem("pages:full-width", JSON.stringify(value));
  }, fullWidth);
  await page.goto(fixture.phantomPageUrl);
  await expect(page.locator(".ProseMirror").first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
}

test("full width keeps a 96px side gutter on a desktop", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWithFullWidth(page, true);
  expect(await columnPadding(page)).toEqual({ left: "96px", right: "96px" });
  await page.screenshot({ path: "test-results/page-full-width-desktop.png" });
});

test("full width uses a 48px gutter on a tablet", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 768, height: 1024 });
  await openWithFullWidth(page, true);
  expect(await columnPadding(page)).toEqual({ left: "48px", right: "48px" });
});

test("full width narrows its gutter on a phone", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openWithFullWidth(page, true);
  expect(await columnPadding(page)).toEqual({ left: "24px", right: "24px" });
});

test("the centred column keeps its small inset", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWithFullWidth(page, false);
  expect(await columnPadding(page)).toEqual({ left: "24px", right: "24px" });
});
