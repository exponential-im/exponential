/**
 * Opening a page doesn't save it (Agent API parity V1, D-0100).
 *
 * The fixture page was written as Markdown, the way an agent writes, so its
 * database block and page link carry no cached names. Their node views fill
 * those names in on mount; that refresh used to autosave the page through
 * `page.update`, bump `docVersion` and record an `editor` revision, which then
 * tripped the 10-minute editing guard on the next agent write. Opening the
 * page must leave the version and history alone, and an agent-style Markdown
 * write must go through without `force`.
 */
import { test, expect, type Page } from "@playwright/test";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;
/** Past the editor's 1-second autosave debounce, with room for the request. */
const PAST_AUTOSAVE_MS = 3_000;

interface PageSnapshot {
  docVersion: number;
  body: string | null;
}

async function trpcQuery<T>(page: Page, path: string, input: unknown): Promise<T> {
  const res = await page.request.get(
    `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`,
  );
  expect(res.ok(), `${path} failed: ${res.status()}`).toBe(true);
  const payload = (await res.json()) as { result: { data: { json: T } } };
  return payload.result.data.json;
}

async function trpcMutation(page: Page, path: string, input: unknown) {
  return page.request.post(`/api/trpc/${path}`, { data: { json: input } });
}

test("opening a Markdown-written page with a database and a page link doesn't save it", async ({ page }) => {
  test.setTimeout(120_000);
  const before = await trpcQuery<PageSnapshot>(page, "page.get", { id: fixture.phantomPageId });

  await page.goto(fixture.phantomPageUrl);
  await expect(page.locator(".ProseMirror").first()).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  // The node views have mounted and refreshed their cached names.
  const block = page.locator('[data-type="database"]');
  await expect(block).toContainText("Phantom fixture table", { timeout: FIRST_PAINT_TIMEOUT });
  await expect(page.getByText("Database block fixture").first()).toBeVisible();

  await page.waitForTimeout(PAST_AUTOSAVE_MS);

  const after = await trpcQuery<PageSnapshot>(page, "page.get", { id: fixture.phantomPageId });
  expect(after.docVersion).toBe(before.docVersion);
  const history = await trpcQuery<{ revisions: { kind: string }[] }>(page, "page.history", {
    id: fixture.phantomPageId,
  });
  expect(history.revisions.filter((r) => r.kind === "editor")).toHaveLength(0);

  // An agent-style whole-page Markdown write lands without `force`.
  const res = await trpcMutation(page, "page.update", {
    id: fixture.phantomPageId,
    body: `${after.body ?? ""}\n\nAppended by an agent.`,
    baseVersion: after.docVersion,
  });
  expect(res.ok(), `page.update failed: ${res.status()} ${await res.text()}`).toBe(true);
});
