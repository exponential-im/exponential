/**
 * Comments on a Decision (ticket 1051): the shared comment block on the
 * decision page. Add a comment from the one-line composer, edit it in place
 * in the same Markdown editor, and delete it.
 *
 * Runs as the fixture user (an owner of the dev-fixture workspace). Each run
 * creates its own decision with a unique suffix and deletes exactly that row
 * afterwards (its comments go with it). See dev-docs/AGENT_VISUAL_TESTING.md.
 */
import { test, expect } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { loadDevEnvOrThrow } from "../scripts/dev-fixture/env";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();
const FIRST_PAINT_TIMEOUT = 90_000;
const RUN = Date.now().toString(36);
const STATEMENT = `E2E comment on decisions ${RUN}`;

test.describe("Comments on a Decision", () => {
  let db: PrismaClient;
  let decisionId: string | undefined;

  test.beforeAll(async () => {
    loadDevEnvOrThrow();
    const prisma = await import("@prisma/client");
    db = new prisma.PrismaClient();
    const workspace = await db.workspace.findUniqueOrThrow({ where: { slug: fixture.workspaceSlug } });
    const decision = await db.decision.create({
      data: {
        workspaceId: workspace.id,
        // Past every number the workspace counter hands out, and its own per run.
        number: 1_000_000 + (Date.now() % 1_000_000_000),
        statement: STATEMENT,
        status: "ACCEPTED",
        source: "MANUAL",
        decidedAt: new Date(),
        createdById: fixture.userId,
      },
    });
    decisionId = decision.id;
  });

  test.afterAll(async () => {
    if (decisionId) await db.decision.deleteMany({ where: { id: decisionId } });
    await db?.$disconnect();
  });

  test("add, edit in place and delete a comment", async ({ page }) => {
    await page.goto(`/w/${fixture.workspaceSlug}/decisions/d/${decisionId!}`);
    // An editor sees the statement as an editable field, not a heading.
    await expect(page.getByText(STATEMENT).first()).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });

    const section = page.getByTestId("decision-comments");
    await section.scrollIntoViewIfNeeded();
    await expect(section.getByText("No comments yet. Start the discussion!")).toBeVisible();
    // Comments only: the decision's changes are its History section.
    await expect(section.getByRole("button", { name: /All activity/ })).toHaveCount(0);

    // The quiet one-line composer opens into the Markdown editor.
    await section.getByRole("button", { name: "Add a comment…" }).click();
    await section.getByRole("textbox").fill("Why not the **cheaper** option?");
    await section.getByRole("button", { name: "Comment", exact: true }).click();

    // The one comment card. Not matched by its text: the text gives way to
    // the editor while the comment is being edited.
    const card = section.locator(".group").first();
    await expect(card).toContainText("Why not the cheaper option?");
    // Markdown is rendered, not shown raw.
    await expect(card.locator("strong", { hasText: "cheaper" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("decision-comment-added.png") });

    // Edit in place: the same editor, with its toolbar and preview. A comment
    // counts as edited only when it changed over a second after it was
    // written (CommentThread), so a fast run must not edit sooner.
    await page.waitForTimeout(1100);
    await card.hover();
    await card.getByRole("button", { name: "Edit comment" }).click();
    const editor = card.getByRole("textbox");
    await expect(editor).toHaveValue("Why not the **cheaper** option?");
    await expect(card.getByRole("button", { name: "Bold" })).toBeVisible();
    await expect(card.getByText("Preview")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("decision-comment-editing.png") });
    await editor.fill("Why not the **cheaper** option? Asking for the budget review.");
    await card.getByRole("button", { name: "Save" }).click();

    await expect(card).toContainText("Asking for the budget review.");
    await expect(card.getByText("(edited)")).toBeVisible();
    await expect(card.getByRole("textbox")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("decision-comment-edited.png") });

    // The comment survives a reload: it is stored, not just in the cache.
    await page.reload();
    await expect(
      page.getByTestId("decision-comments").getByText("Asking for the budget review."),
    ).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

    const stored = page
      .getByTestId("decision-comments")
      .locator(".group", { hasText: "Asking for the budget review." });
    await stored.hover();
    await stored.getByRole("button", { name: "Delete comment" }).click();
    await expect(page.getByTestId("decision-comments").getByText("Asking for the budget review.")).toHaveCount(0);
  });
});
