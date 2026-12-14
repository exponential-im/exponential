/**
 * The Status select on the ticket page shows every status. Mantine's default
 * 220px list cut it off after "Done", so Archived looked like it did not exist.
 * Needs a real browser: what matters is layout, which unit tests do not do.
 *
 * Reads only - it never picks an option, so it can run beside other specs.
 */
import { test, expect, type Page } from "@playwright/test";
import { TICKET_STATUSES } from "../src/lib/ticket-statuses";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;
const ticketUrl = `/w/${fixture.workspaceSlug}/products/${fixture.productSlug}/tickets/${fixture.shortIdTicket.number}`;

async function openStatusList(page: Page, height: number) {
  await page.setViewportSize({ width: 1440, height });
  await page.goto(ticketUrl);
  const statusRow = page
    .locator("div.flex.items-center")
    .filter({ has: page.getByText("Status", { exact: true }) })
    .last();
  const input = statusRow.locator("..").getByRole("textbox").first();
  await expect(input).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await input.click();
  const list = page.getByRole("listbox");
  await expect(list).toBeVisible();
  return list;
}

test("all statuses fit on a desktop screen, one line each", async ({ page }) => {
  const list = await openStatusList(page, 900);
  const options = list.getByRole("option");
  await expect(options).toHaveText(TICKET_STATUSES.map((s) => s.label));
  for (const { label } of TICKET_STATUSES) {
    await expect(list.getByRole("option", { name: label, exact: true })).toBeInViewport({ ratio: 1 });
  }
  const heights = await options.evaluateAll((els) => els.map((el) => el.clientHeight));
  expect(new Set(heights).size, `option heights: ${heights.join(", ")}`).toBe(1);
});

test("on a short screen the list stays on screen and shows its scrollbar", async ({ page }) => {
  const list = await openStatusList(page, 500);
  await expect
    .poll(async () => {
      const box = await list.boundingBox();
      return box ? box.y >= 0 && box.y + box.height <= 500 : false;
    })
    .toBe(true);
  const archived = list.getByRole("option", { name: "Archived", exact: true });
  await expect(archived).not.toBeInViewport({ ratio: 1 });
  await expect(list.locator('[data-mantine-scrollbar][data-orientation="vertical"]')).toBeVisible();
  await archived.scrollIntoViewIfNeeded();
  await expect(archived).toBeInViewport({ ratio: 0.99 });
});
