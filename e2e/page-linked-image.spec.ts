/**
 * A linked web image stays a link and renders (Agent API parity V2, D-0105).
 *
 * An agent that copies a page in keeps external images as `![](https://…)`
 * in the Markdown body rather than uploading them. The page must show them:
 * the editor's Image node is block-level and the CSP allows `img-src https:`.
 * The spec writes such a body through `page.create` (the agent path), opens
 * the page and checks the image element is there with its link, and that
 * the browser reported no CSP violation for it.
 */
import { test, expect, type Page } from "@playwright/test";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 60_000;
const IMAGE_URL = "https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg";

async function trpc<T>(page: Page, method: "GET" | "POST", path: string, input: unknown): Promise<T> {
  const res =
    method === "GET"
      ? await page.request.get(`/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`)
      : await page.request.post(`/api/trpc/${path}`, { data: { json: input } });
  expect(res.ok(), `${path} failed: ${res.status()} ${await res.text()}`).toBe(true);
  return ((await res.json()) as { result: { data: { json: T } } }).result.data.json;
}

test("a page body with a linked https image renders the image", async ({ page }) => {
  test.setTimeout(120_000);
  const cspViolations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy/i.test(msg.text()) && msg.text().includes("upload.wikimedia.org")) {
      cspViolations.push(msg.text());
    }
  });

  const { workspaceId } = await trpc<{ workspaceId: string }>(page, "GET", "page.get", {
    id: fixture.databasePageId,
    format: "outline",
  });
  const created = await trpc<{ id: string; url: string }>(page, "POST", "page.create", {
    workspaceId,
    title: "Linked image fixture",
    body: `# Linked image fixture\n\n![Example](${IMAGE_URL})\n\nCopied in by an agent.`,
  });

  try {
    await page.goto(new URL(created.url).pathname);
    const editor = page.locator(".ProseMirror").first();
    await expect(editor).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
    const image = editor.locator(`img[src="${IMAGE_URL}"]`);
    await expect(image).toHaveCount(1);
    await expect(image).toHaveAttribute("alt", "Example");
    expect(cspViolations).toEqual([]);
  } finally {
    // Leave the editor first, so its one-time doc migration can't race the delete.
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await page.goto("about:blank");
    await trpc(page, "POST", "page.delete", { id: created.id });
  }
});
