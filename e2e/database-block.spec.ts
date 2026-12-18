/**
 * The database block end to end (ADR-0078, royal.cocoa V2): on a fixture
 * page, `/database` inserts a block; a select property is added from the
 * header; a row is added and two cells typed; a reload shows the values; the
 * row opens as a page with its property header and a crumb back.
 *
 * The first spec to drive `RichDocEditor`; kept to the tracer path. The
 * second (ADR-0089, V5) puts a second block of one database on the page,
 * showing a filtered view of its own.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;

// Both specs edit the same fixture page: run them one after the other, or
// each one's autosave conflicts with the other's.
test.describe.configure({ mode: "serial" });

/**
 * Wait for the block's pending cell write to land. The block sets `aria-busy`
 * while `database.updateRow` is in flight; a reload during that window
 * aborts the request, so the spec waits for it to clear before reloading.
 * (Network events are no use here: the tRPC link streams the response.)
 */
async function rowWriteSettled(block: Locator) {
  // A quick write may already have landed before the first poll; that is fine.
  await expect(block).toHaveAttribute("aria-busy", "true", { timeout: 2_000 }).catch(() => undefined);
  await expect(block).toHaveAttribute("aria-busy", "false");
}

async function openEditor(page: Page) {
  await page.goto(fixture.databasePageUrl);
  const editor = page.locator(".ProseMirror").first();
  await expect(editor).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  return editor;
}

test("/database inserts a block; cells persist; the row is a page", async ({ page }) => {
  test.setTimeout(180_000);
  const editor = await openEditor(page);

  // Insert the block from the slash menu at the end of the body.
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/database");
  await page.getByRole("button", { name: /A typed table/ }).click();

  const block = page.locator('[data-type="database"]');
  await expect(block).toBeVisible();
  await expect(block).toContainText("New database");

  // Add a select property from the header.
  await block.getByRole("button", { name: "Add a property" }).click();
  const editorPopover = page.getByRole("dialog", { name: "Add a property" });
  await expect(editorPopover).toBeVisible();
  await editorPopover.getByLabel("Name").first().fill("Status");
  await editorPopover.getByLabel("Type").first().click();
  await page.getByRole("option", { name: "Select", exact: true }).click();
  await editorPopover.getByLabel("New option").first().fill("Tracked");
  await editorPopover.getByRole("button", { name: "Add option" }).click();
  await editorPopover.getByRole("button", { name: "Add", exact: true }).click();
  await expect(block.getByRole("columnheader", { name: /Status/ })).toBeVisible();

  // Rename and remove a property: the writes return only the property
  // (D-0104), and the block re-reads its schema after each.
  await block.getByRole("button", { name: "Add a property" }).click();
  const addPopover = page.getByRole("dialog", { name: "Add a property" });
  await addPopover.getByLabel("Name").first().fill("Notes");
  await addPopover.getByRole("button", { name: "Add", exact: true }).click();
  await expect(block.getByRole("columnheader", { name: /Notes/ })).toBeVisible();
  await block.getByRole("button", { name: "Edit property Notes" }).click();
  const notesPopover = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Save" }) });
  await notesPopover.getByLabel("Name").first().fill("Remarks");
  await notesPopover.getByRole("button", { name: "Save" }).click();
  await expect(block.getByRole("columnheader", { name: /Remarks/ })).toBeVisible();
  await expect(block.getByRole("columnheader", { name: /Notes/ })).toHaveCount(0);
  await block.getByRole("button", { name: "Edit property Remarks" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
  await expect(block.getByRole("columnheader", { name: /Remarks/ })).toHaveCount(0);
  await expect(block.getByRole("columnheader", { name: /Status/ })).toBeVisible();

  // Add a row and type its title.
  await block.getByRole("button", { name: "New page" }).click();
  const titleInput = block.getByRole("textbox", { name: "Name" });
  await expect(titleInput).toBeVisible();
  await titleInput.fill("Alert latency");
  await titleInput.press("Enter");
  await expect(block.getByRole("link", { name: "Alert latency" })).toBeVisible();
  await rowWriteSettled(block);

  // Pick the select value. The cell shows it at once (optimistically).
  await block.getByRole("button", { name: "Status", exact: true }).first().click();
  await page.getByRole("option", { name: "Tracked", exact: true }).click();
  await expect(block.getByText("Tracked", { exact: true })).toBeVisible();
  await rowWriteSettled(block);

  // The values are on the server: a fresh load shows them.
  await page.reload();
  const reloaded = page.locator('[data-type="database"]');
  await expect(reloaded).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(reloaded.getByRole("link", { name: "Alert latency" })).toBeVisible();
  await expect(reloaded.getByText("Tracked", { exact: true })).toBeVisible();

  // The row is a page: its properties above the body, a crumb to the holder.
  await reloaded.getByRole("link", { name: "Alert latency" }).click();
  await expect(page).toHaveURL(/\/pages\/[a-z0-9]+$/);
  const header = page.getByTestId("row-properties");
  await expect(header).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(header).toContainText("Status");
  await expect(header).toContainText("Tracked");
  await expect(page.getByTestId("page-database-crumb")).toBeVisible();
});

test("a second block of the same database shows its own view; both persist", async ({ page }) => {
  test.setTimeout(240_000);
  const editor = await openEditor(page);

  // A fresh database at the end of the body, renamed so the slash menu can name it.
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/database");
  await page.getByRole("button", { name: /A typed table/ }).click();
  const inserted = page.locator('[data-type="database"]').filter({ hasText: "0 rows" }).last();
  await expect(inserted).toContainText("New database");
  const databaseId = await inserted.getAttribute("data-database-id");
  expect(databaseId).toBeTruthy();
  const first = page.locator(`[data-type="database"][data-database-id="${databaseId}"]`);
  const nameInput = first.getByRole("textbox", { name: "Database name" });
  // Right after insertion the editor can take the first click as a selection.
  await expect(async () => {
    await first.getByRole("button", { name: "New database" }).click();
    await expect(nameInput).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await nameInput.fill("Problems");
  await nameInput.press("Enter");
  await expect(first.getByRole("button", { name: "Problems" })).toBeVisible();

  // Two rows.
  for (const title of ["Alert latency", "Coverage"]) {
    await first.getByRole("button", { name: "New page" }).click();
    const titleInput = first.getByRole("textbox", { name: "Name" });
    await titleInput.fill(title);
    await titleInput.press("Enter");
    await expect(first.getByRole("link", { name: title })).toBeVisible();
    await rowWriteSettled(first);
  }

  // A second block of the same database from the slash menu: a new view of its own.
  // Clicking the air under the last block puts the caret at the end of the page.
  const surface = page.locator(".knowledge-page").first();
  const box = (await surface.boundingBox())!;
  await surface.click({ position: { x: 20, y: box.height - 8 } });
  await page.keyboard.press("Enter");
  await page.keyboard.type("/Problems");
  await page.getByRole("button", { name: /Another block of Problems/ }).click();
  const blocks = page.locator(`[data-type="database"][data-database-id="${databaseId}"]`);
  await expect(blocks).toHaveCount(2);
  const second = blocks.nth(1);
  await expect(second.getByRole("tab", { name: "Table 2" })).toHaveAttribute("aria-selected", "true");

  // Filter the second block's view only.
  await second.getByRole("button", { name: "Filter" }).click();
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByLabel("Value").last().fill("latency");
  await page.keyboard.press("Escape");
  await expect(second.getByRole("link", { name: "Coverage" })).toHaveCount(0, { timeout: 15_000 });
  await expect(second.getByRole("link", { name: "Alert latency" })).toBeVisible();
  await expect(blocks.nth(0).getByRole("link", { name: "Coverage" })).toBeVisible();

  // Both blocks, and the second one's view, survive a reload.
  await page.waitForTimeout(2_000);
  await page.reload();
  const reloaded = page.locator(`[data-type="database"][data-database-id="${databaseId}"]`);
  await expect(reloaded).toHaveCount(2, { timeout: FIRST_PAINT_TIMEOUT });
  await expect(reloaded.nth(0).getByRole("link", { name: "Coverage" })).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(reloaded.nth(0).getByRole("link", { name: "Alert latency" })).toBeVisible();
  await expect(reloaded.nth(1).getByRole("tab", { name: "Table 2" })).toHaveAttribute("aria-selected", "true");
  await expect(reloaded.nth(1).getByRole("link", { name: "Alert latency" })).toBeVisible();
  await expect(reloaded.nth(1).getByRole("link", { name: "Coverage" })).toHaveCount(0);
});

test("a formula column computes from the row, and its sum shows in the footer after a reload", async ({ page }) => {
  test.setTimeout(240_000);
  const editor = await openEditor(page);

  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/database");
  await page.getByRole("button", { name: /A typed table/ }).click();
  const inserted = page.locator('[data-type="database"]').filter({ hasText: "0 rows" }).last();
  const databaseId = await inserted.getAttribute("data-database-id");
  const block = page.locator(`[data-type="database"][data-database-id="${databaseId}"]`);

  // A number column, then a formula over it — typed and checked in the header's editor.
  const addProperty = async (name: string, type: string, formula?: string) => {
    await block.getByRole("button", { name: "Add a property" }).click();
    const popover = page.getByRole("dialog", { name: "Add a property" });
    await popover.getByLabel("Name").first().fill(name);
    await popover.getByLabel("Type").first().click();
    await page.getByRole("option", { name: type, exact: true }).click();
    if (formula) await popover.getByLabel(/Formula/).first().fill(formula);
    await popover.getByRole("button", { name: "Add", exact: true }).click();
    await expect(block.getByRole("columnheader", { name: new RegExp(name) })).toBeVisible();
  };
  await addProperty("Price", "Number");

  for (const [title, price] of [["Basin", "10"], ["Tap", "5"]] as const) {
    await block.getByRole("button", { name: "New page" }).click();
    const titleInput = block.getByRole("textbox", { name: "Name" });
    await titleInput.fill(title);
    await titleInput.press("Enter");
    await expect(block.getByRole("link", { name: title })).toBeVisible();
    await rowWriteSettled(block);
    const row = block.locator("tbody tr").filter({ has: page.getByRole("link", { name: title }) });
    await row.locator("td[data-property-id]").nth(1).dblclick();
    const priceInput = block.getByRole("textbox", { name: "Price" });
    await priceInput.fill(price);
    await priceInput.press("Enter");
    await rowWriteSettled(block);
  }

  await addProperty("Doubled", "Formula", 'prop("Price") * 2');
  await expect(block.locator("tbody tr").filter({ hasText: "Basin" })).toContainText("20");

  // Sum the formula column from its footer cell.
  const footer = block.getByTestId("database-totals");
  await footer.hover();
  await block.getByRole("button", { name: "Total for Doubled" }).click();
  await page.getByRole("menuitem", { name: "Sum" }).click();
  await expect(footer).toContainText("Sum 30", { timeout: 15_000 });

  await page.waitForTimeout(1_500);
  await page.reload();
  const reloaded = page.locator(`[data-type="database"][data-database-id="${databaseId}"]`);
  await expect(reloaded.getByTestId("database-totals")).toContainText("Sum 30", { timeout: FIRST_PAINT_TIMEOUT });
  await expect(reloaded.locator("tbody tr").filter({ hasText: "Tap" })).toContainText("10");
});
