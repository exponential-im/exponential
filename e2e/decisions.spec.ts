/**
 * Decisions V1 (ADR-0060, ticket royal.ram): "Log a decision" on the fixture
 * meeting, draft review on the meeting's Outputs tab, and the Source facet on
 * the Decision Log. Runs authenticated via
 * the storageState minted in global-setup, against the seeded dev-fixture
 * data: a Daily Standup recording with one confirmed decision (D-0001 on a
 * fresh workspace) already logged against it.
 *
 * Assertions are functional (rows, labels, facet counts); a full-page
 * screenshot is attached to every test for human review rather than
 * pixel-diffed — see dev-docs/AGENT_VISUAL_TESTING.md.
 */
import { test, expect, type Page } from "@playwright/test";
import { loadDevEnvOrThrow } from "../scripts/dev-fixture/env";
import { FIXTURE } from "../scripts/dev-fixture/seed";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();

async function attachScreenshot(page: Page, name: string) {
  await test.info().attach(name, {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
}

/** First hit on a `next dev` route pays compile + fetch; anchor once, generously. */
const FIRST_PAINT_TIMEOUT = 60_000;

/** The meeting page opened on its Outputs tab, where decisions are listed and triaged. */
function outputsUrl(): string {
  return `${fixture.meetingUrl}?tab=outputs`;
}

/**
 * The decision page's statement. The fixture user can edit the decisions it
 * logs, so the page shows the statement as an in-place field (ticket 1049).
 */
function decisionStatement(page: Page) {
  return page.getByLabel("Decision statement");
}

/** The status badge, which opens the lifecycle menu for an editor. */
function statusBadge(page: Page) {
  return page.getByRole("button", { name: /^Status: .*Change status$/ });
}

/** The Mantine modal titled "Log a decision" (the Zoe drawer is also a dialog). */
function logDecisionModal(page: Page) {
  return page.getByRole("dialog").filter({ has: page.getByText("Log a decision", { exact: true }) });
}

test("Log a decision from the fixture meeting, with a transcript turn as evidence", async ({ page }) => {
  await page.goto(outputsUrl());
  await expect(page.getByRole("heading", { name: "Daily Standup" }).first()).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });

  // The Outputs tab's Decisions column lists the seeded decision by label.
  await expect(page.getByRole("tab", { name: /^Outputs/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".mp-dec__item", { hasText: fixture.decisionLabel })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });

  // Mark one transcript turn as evidence: the per-turn action is hover-revealed.
  await page.getByRole("tab", { name: /^Transcript/ }).click();
  await expect(page).toHaveURL(/\?tab=transcript$/);
  const firstTurn = page.locator(".mp-turn").first();
  await expect(firstTurn).toBeVisible();
  await firstTurn.hover();
  await firstTurn.getByRole("button", { name: "Use as evidence" }).click();
  await expect(page.getByRole("status")).toContainText("1 turn marked as evidence");

  // Log it. The statement is unique per run so re-runs against the same DB stay unambiguous.
  const statement = `E2E: ship the peek drawer first (${Date.now()})`;
  await page.getByRole("status").getByRole("button", { name: "Log a decision" }).click();
  const modal = logDecisionModal(page);
  await expect(modal).toBeVisible();
  await expect(modal.getByText("1 transcript turn")).toBeVisible();
  await modal.getByLabel("Decision").fill(statement);
  await modal.getByRole("button", { name: "Log decision" }).click();

  // Success toast carries the new label; the Outputs tab now lists the decision.
  await expect(page.getByText(/D-\d{4} logged/)).toBeVisible();
  await page.getByRole("tab", { name: /^Outputs/ }).click();
  await expect(page).toHaveURL(/\?tab=outputs$/);
  const newItem = page.locator(".mp-dec__item", { hasText: statement });
  await expect(newItem).toBeVisible();
  await expect(newItem).toContainText("1 transcript turn quoted");
  await attachScreenshot(page, "meeting-outputs-decisions");

  // The detail page deep-links the evidence quote back to its transcript turn.
  await newItem.getByRole("link").click();
  await expect(decisionStatement(page)).toHaveValue(statement, { timeout: FIRST_PAINT_TIMEOUT });
  const evidenceLink = page.locator('a[href*="?tab=transcript#turn-"]').first();
  await expect(evidenceLink).toBeVisible();
  await expect(page.getByText("Decided in")).toBeVisible();
  await attachScreenshot(page, "decision-detail-evidence");
});

test("Decision Log: Source facet separates meeting decisions from manual ones", async ({ page }) => {
  await page.goto(fixture.decisionsUrl);
  await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });
  const decisionRows = page.locator('a.dec-row[data-kind="decision"]');
  const adrRows = page.locator('a.dec-row:not([data-kind="decision"])');
  const sourceFacet = page.getByRole("group", { name: "Filter by source" });

  // The seeded meeting decision is there, grouped under its ceremony.
  await expect(decisionRows.filter({ hasText: fixture.decisionLabel })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });
  await expect(page.locator(".dec-group__head", { hasText: "Daily Standup" })).toContainText("Ceremony");

  // Meeting facet: only meeting-sourced decisions, never an ADR row.
  await sourceFacet.getByRole("button", { name: /^Meeting/ }).click();
  await expect(decisionRows.filter({ hasText: fixture.decisionLabel })).toBeVisible();
  await expect(adrRows).toHaveCount(0);
  await expect(decisionRows.filter({ hasText: "Logged by hand" })).toHaveCount(0);

  // Manual create from the log itself. Unique per run, as above.
  const statement = `E2E: one workspace-wide D- sequence (${Date.now()})`;
  await page.getByRole("button", { name: "New decision" }).click();
  const modal = logDecisionModal(page);
  await expect(modal).toBeVisible();
  await modal.getByLabel("Decision").fill(statement);
  await modal.getByRole("button", { name: "Log decision" }).click();
  await expect(page.getByText(/D-\d{4} logged/)).toBeVisible();

  // Manual facet: the new row, marked as logged by hand and workspace-wide; the meeting one is gone.
  await sourceFacet.getByRole("button", { name: /^Manual/ }).click();
  const manualRow = decisionRows.filter({ hasText: statement });
  await expect(manualRow).toBeVisible();
  await expect(manualRow).toContainText("Logged by hand");
  await expect(manualRow).toContainText("Workspace-wide");
  await expect(decisionRows.filter({ hasText: fixture.decisionLabel })).toHaveCount(0);
  await expect(page.locator(".dec-group__head", { hasText: "Workspace" })).toBeVisible();

  // Back to all sources: both are listed.
  await sourceFacet.getByRole("button", { name: "All sources" }).click();
  await expect(decisionRows.filter({ hasText: fixture.decisionLabel })).toBeVisible();
  await expect(manualRow).toBeVisible();
  await attachScreenshot(page, "decision-log-source-facet");
});

test("Review extracted draft decisions: confirm publishes to the log, reject keeps it out", async ({ page }) => {
  const { confirm, reject, resolve } = fixture.draftDecisionStatements;
  await page.goto(outputsUrl());
  await expect(page.getByRole("heading", { name: "Daily Standup" }).first()).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });

  // The Outputs tab is the one place extracted outputs are triaged: drafts
  // under "To review", then a column each for actions, decisions and open
  // questions. The extraction entry point is the rail's single button.
  const outputs = page.getByTestId("outputs-tab");
  await expect(outputs).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  // Exact labels: "Draft actions" in the review area must not stand in for the column.
  for (const column of [/^\s*Actions\s*$/, /^\s*Decisions\s*$/, /^\s*Open questions\s*$/]) {
    await expect(outputs.locator(".mp-card__label", { hasText: column })).toBeVisible();
  }
  const extractButton = page.locator(".mp-rail").getByRole("button", { name: "Extract outputs" });
  await expect(extractButton).toBeVisible();

  // All three seeded drafts sit in the review panel; none is a logged decision yet.
  const drafts = page.getByTestId("decisions-draft-panel");
  await expect(drafts).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(page.getByTestId("outputs-review")).toContainText("To review");
  const cardWith = (text: string) =>
    drafts.getByTestId("draft-decision").filter({ has: page.getByText(text, { exact: true }) });
  const confirmCard = cardWith(confirm);
  const rejectCard = cardWith(reject);
  const resolveCard = cardWith(resolve);
  await expect(drafts.getByTestId("draft-decision")).toHaveCount(3);
  await expect(confirmCard).toBeVisible();
  await expect(rejectCard).toBeVisible();
  await expect(resolveCard).toBeVisible();
  await expect(page.locator(".mp-dec__item", { hasText: confirm })).toHaveCount(0);
  // The open question sits in the Open questions column until it is resolved.
  const openItem = page.locator(".mp-dec__item", { hasText: fixture.openQuestionStatement });
  await expect(openItem).toBeVisible();
  await expect(openItem.locator(".mp-dec__dot")).toHaveAttribute("data-status", "OPEN");
  await expect(resolveCard).toContainText("Resolves");
  await attachScreenshot(page, "meeting-outputs-draft-decisions");

  // Edit in place: the new statement replaces the old one in the panel.
  const edited = `${confirm} (edited ${Date.now()})`;
  await confirmCard.getByRole("button", { name: "Edit" }).click();
  const editModal = page.getByRole("dialog").filter({ has: page.getByText("Edit draft decision", { exact: true }) });
  await expect(editModal).toBeVisible();
  await editModal.getByLabel("Decision").fill(edited);
  await editModal.getByRole("button", { name: "Save draft" }).click();
  await expect(editModal).toHaveCount(0);
  await expect(cardWith(edited)).toBeVisible();

  // Reject: the card goes, nothing is logged.
  await rejectCard.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(rejectCard).toHaveCount(0);
  await expect(page.locator(".mp-dec__item", { hasText: reject })).toHaveCount(0);

  // Confirm: the toast names the label and the draft becomes a listed decision.
  await cardWith(edited).getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText(/D-\d{4} logged/)).toBeVisible();
  await expect(cardWith(edited)).toHaveCount(0);
  const item = page.locator(".mp-dec__item", { hasText: edited });
  await expect(item).toBeVisible();
  await expect(item).toContainText("1 transcript turn quoted");
  // Resolve: accepting the resolution draft changes the open question's
  // status instead of adding a row — it moves to Decisions, keeps its label,
  // and the draft is gone.
  const openLabel = (await openItem.locator(".mp-dec__label").textContent())?.trim() ?? "";
  expect(openLabel).toMatch(/^D-\d{4}$/);
  await resolveCard.getByRole("button", { name: /^Accept D-\d{4}$/ }).click();
  await expect(page.getByText(`${openLabel} logged`)).toBeVisible();
  await expect(drafts).toHaveCount(0);
  await expect(openItem.locator(".mp-dec__dot")).toHaveAttribute("data-status", "ACCEPTED");
  await expect(openItem.locator(".mp-dec__label")).toHaveText(openLabel);
  // The answer is recorded on the resolved decision's body, not as a row of its own.
  await expect(openItem).toContainText(resolve);
  await expect(
    page.locator(".mp-dec__item", { hasText: resolve }).filter({ hasNotText: fixture.openQuestionStatement }),
  ).toHaveCount(0);
  // Drafts reviewed: the rail button is still the way to extract again.
  await expect(extractButton).toBeVisible();
  await expect(extractButton).toBeEnabled();

  // It now lists in the Decision Log under Source = Meeting.
  await page.goto(fixture.decisionsUrl);
  const decisionRows = page.locator('a.dec-row[data-kind="decision"]');
  await expect(decisionRows.filter({ hasText: edited })).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(decisionRows.filter({ hasText: reject })).toHaveCount(0);
  await expect(decisionRows.filter({ hasText: resolve })).toHaveCount(0);
  await attachScreenshot(page, "decision-log-after-confirm");
});

test("Decision graph: clicking a decision opens it in the peek drawer, in both views", async ({ page }) => {
  const graphUrl = fixture.decisionsUrl.replace(/\/decisions$/, "/decisions/graph");
  const peekKey = `decision-${fixture.decisionId}`;
  const drawer = page.getByRole("dialog", { name: /Decision details/ });

  // Timeline (default view): a plain click on a card peeks instead of navigating.
  await page.goto(graphUrl);
  await expect(page.getByRole("heading", { name: "Decision graph" })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });
  const card = page.locator(`a.dtl__card[data-kind="decision"]`, { hasText: fixture.decisionLabel });
  await expect(card).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await card.click();
  await expect(drawer).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/decisions/graph\\?peek=${peekKey}$`));
  await expect(drawer.getByText(fixture.decisionLabel).first()).toBeVisible();
  await expect(drawer.getByRole("link", { name: "Open full page" })).toHaveAttribute(
    "href",
    `${fixture.decisionsUrl}/d/${fixture.decisionLabel}`,
  );
  // The graph stays mounted under the drawer, and the card is marked as peeked.
  await expect(card).toHaveAttribute("data-peeked", "");
  await attachScreenshot(page, "decision-graph-timeline-peek");

  await drawer.getByRole("button", { name: "Close peek" }).click();
  await expect(drawer).toBeHidden();
  await expect(page).not.toHaveURL(/peek=/);

  // Network view: a node click peeks the same way.
  await page.goto(`${graphUrl}?view=network`);
  // Anchored: the network also draws synced ADRs, and "FIND-0001" contains "D-0001".
  const node = page.locator(".react-flow__node", { hasText: new RegExp(`^${fixture.decisionLabel}\\s`) });
  await expect(node).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  // Dispatched rather than a pointer click: on a long-lived dev database the
  // workspace has far more nodes than a fresh seed, `fitView` stops at the
  // canvas's minimum zoom, and the node can sit outside the visible canvas,
  // where a pointer click can't reach (the canvas pans, it doesn't scroll).
  await node.dispatchEvent("click");
  await expect(drawer).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`[?&]peek=${peekKey}$`));
  await expect(page).toHaveURL(/view=network/);
  await attachScreenshot(page, "decision-graph-network-peek");
});

/**
 * Required approvers (ADR-0090, ticket amber.raven), the tracer path: the
 * fixture user logs a Proposed decision naming the colleague as required
 * approver; the Decision Log says it is waiting on them; the colleague, in
 * their own session, finds it under Inbox, Waiting on me, and approves; the
 * decision is Accepted with the colleague as a decider and the Log no longer
 * says "Waiting on".
 */
test("Required approver: the named member approves from their Inbox and the decision becomes Accepted", async ({
  page,
  browser,
  baseURL,
}) => {
  loadDevEnvOrThrow();
  const { PrismaClient } = await import("@prisma/client");
  const { mintSessionCookie } = await import("../scripts/dev-fixture/session");
  const db = new PrismaClient();
  const session = await mintSessionCookie(db, { email: FIXTURE.colleagueEmail });
  await db.$disconnect();

  // The fixture user logs a decision from the Decision Log and names the
  // colleague as a required approver. Naming one makes it start as Proposed.
  await page.goto(fixture.decisionsUrl);
  await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });
  const statement = `E2E: the classifier may raise an Alert (${Date.now()})`;
  await page.getByRole("button", { name: "New decision" }).click();
  const modal = logDecisionModal(page);
  await expect(modal).toBeVisible();
  await modal.getByLabel("Decision").fill(statement);
  await modal.getByRole("textbox", { name: "Required approvers" }).click();
  await page.getByRole("option", { name: fixture.colleagueName, exact: true }).click();
  await expect(modal.getByText("It starts as proposed and is accepted when they have all approved.")).toBeVisible();
  await page.keyboard.press("Escape");
  await modal.getByRole("button", { name: "Log decision" }).click();
  await expect(page.getByText(/D-\d{4} logged/)).toBeVisible();

  // The Log row says who it is waiting on, and it is still Proposed.
  const logRow = page.locator('a.dec-row[data-kind="decision"]').filter({ hasText: statement });
  await expect(logRow).toBeVisible();
  await expect(logRow.getByTestId("dec-waiting-on")).toHaveText(`Waiting on ${fixture.colleagueName}`);
  await expect(logRow).toContainText("Proposed");
  await attachScreenshot(page, "decision-log-waiting-on");

  // On the decision's page the fixture user sees the approver, and has no
  // Approve button: they are not the one being asked.
  await page.getByRole("link", { name: "View in the Decision Log" }).click();
  await expect(decisionStatement(page)).toHaveValue(statement, { timeout: FIRST_PAINT_TIMEOUT });
  const approvals = page.getByTestId("decision-approvals");
  await expect(approvals.getByTestId("decision-approver")).toContainText(fixture.colleagueName);
  await expect(approvals.getByTestId("decision-approver")).toContainText("Waiting");
  await expect(approvals.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await attachScreenshot(page, "decision-waiting-on-approver");

  // The colleague, signed in as themselves, finds it under Inbox, Waiting on
  // me, opens it and approves.
  const colleagueContext = await browser.newContext({
    baseURL,
    storageState: {
      cookies: [
        {
          name: session.cookieName,
          value: session.cookieValue,
          domain: "localhost",
          path: "/",
          expires: Math.floor(session.expiresAt.getTime() / 1000),
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
  });
  try {
    const colleaguePage = await colleagueContext.newPage();
    await colleaguePage.goto("/inbox?tab=waiting");
    const inboxRow = colleaguePage.locator(".wsa-item").filter({ hasText: statement });
    await expect(inboxRow).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
    await expect(inboxRow).toContainText("your approval is needed");
    await attachScreenshot(colleaguePage, "inbox-waiting-on-me-approval");
    await inboxRow.click();

    const theirApprovals = colleaguePage.getByTestId("decision-approvals");
    await expect(theirApprovals).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
    await expect(theirApprovals).toContainText("Your approval is needed");
    await attachScreenshot(colleaguePage, "inbox-peek-approve");
    await theirApprovals.getByRole("button", { name: "Approve", exact: true }).click();
    // Their part is done: it leaves their Waiting on me list, and the peek,
    // which belongs to the row, closes with it.
    await expect(inboxRow).toHaveCount(0);
    await expect(colleaguePage.getByText(/Nothing is waiting on you/)).toBeVisible();
    await attachScreenshot(colleaguePage, "inbox-after-approving");
  } finally {
    await colleagueContext.close();
  }

  // Back in the fixture user's session: Accepted, with the colleague as a
  // decider, and nothing is waiting any more.
  await page.reload();
  await expect(decisionStatement(page)).toHaveValue(statement, { timeout: FIRST_PAINT_TIMEOUT });
  // The status badge's text is lower case in the DOM and upper-cased by CSS.
  await expect(page.getByText(/^accepted$/i).first()).toBeVisible();
  await expect(page.getByText(/^Deciders: /)).toContainText(fixture.colleagueName);
  await expect(page.getByTestId("decision-approvals")).not.toContainText("Waiting on");
  await attachScreenshot(page, "decision-accepted-after-approval");

  await page.goto(fixture.decisionsUrl);
  const acceptedRow = page.locator('a.dec-row[data-kind="decision"]').filter({ hasText: statement });
  await expect(acceptedRow).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  await expect(acceptedRow).toContainText(/accepted/i);
  await expect(acceptedRow.getByTestId("dec-waiting-on")).toHaveCount(0);
});

test("Decision History: who logged and accepted a decision, and when", async ({ page }) => {
  await page.goto(fixture.decisionsUrl);
  await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });

  const statement = `E2E: history shows who accepted (${Date.now()})`;
  await page.getByRole("button", { name: "New decision" }).click();
  const modal = logDecisionModal(page);
  await expect(modal).toBeVisible();
  await modal.getByLabel("Decision").fill(statement);
  await modal.getByRole("button", { name: "Log decision" }).click();
  await expect(page.getByText(/D-\d{4} logged/)).toBeVisible();

  const row = page.locator('a.dec-row[data-kind="decision"]', { hasText: statement });
  const href = await row.getAttribute("href");
  expect(href).toBeTruthy();
  await page.goto(href!);
  await expect(decisionStatement(page)).toHaveValue(statement, { timeout: FIRST_PAINT_TIMEOUT });

  const history = page.getByTestId("decision-history");
  await expect(history).toContainText("logged this decision", { timeout: FIRST_PAINT_TIMEOUT });
  await expect(history.locator("time")).toHaveCount(1);

  // A decision logged by hand starts out accepted: send it back, then accept it.
  await statusBadge(page).click();
  await page.getByRole("menuitem", { name: "Mark proposed" }).click();
  await expect(history).toContainText("changed the status (Accepted → Proposed)");
  await statusBadge(page).click();
  await page.getByRole("menuitem", { name: "Mark accepted" }).click();
  await expect(history).toContainText("accepted this decision (Proposed → Accepted)");
  await expect(history.locator("time")).toHaveCount(3);
  await expect(history).toContainText("Dev Fixture");
  await history.scrollIntoViewIfNeeded();
  await attachScreenshot(page, "decision-history");
});

test("Decision page: edit the title, statement and status in place", async ({ page }) => {
  await page.goto(fixture.decisionsUrl);
  await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT,
  });

  const stamp = Date.now();
  const statement = `E2E: edit in place (${stamp})`;
  await page.getByRole("button", { name: "New decision" }).click();
  const modal = logDecisionModal(page);
  await modal.getByLabel("Decision").fill(statement);
  await modal.getByRole("button", { name: "Log decision" }).click();
  await expect(page.getByText(/D-\d{4} logged/)).toBeVisible();

  const row = page.locator('a.dec-row[data-kind="decision"]', { hasText: statement });
  await page.goto((await row.getAttribute("href"))!);
  await expect(decisionStatement(page)).toHaveValue(statement, { timeout: FIRST_PAINT_TIMEOUT });

  // Untitled: the statement is the heading, and "Add a title" opens the field.
  await page.getByRole("button", { name: "Add a title" }).click();
  const title = page.getByLabel("Decision title");
  await expect(title).toBeFocused();
  await title.fill(`Edit in place ${stamp}`);
  await title.press("Enter");

  const nextStatement = `${statement}, edited`;
  await decisionStatement(page).fill(nextStatement);
  await decisionStatement(page).press("Enter");

  await statusBadge(page).click();
  await page.getByRole("menuitem", { name: "Mark proposed" }).click();
  await expect(statusBadge(page)).toHaveAccessibleName(/proposed/i);

  const history = page.getByTestId("decision-history");
  await expect(history).toContainText("changed the status (Accepted → Proposed)");

  // Saved, not only shown: a reload reads them back from the server.
  await page.reload();
  await expect(page.getByLabel("Decision title")).toHaveValue(`Edit in place ${stamp}`, {
    timeout: FIRST_PAINT_TIMEOUT,
  });
  await expect(decisionStatement(page)).toHaveValue(nextStatement);
  await expect(statusBadge(page)).toHaveAccessibleName(/proposed/i);
  await attachScreenshot(page, "decision-edit-in-place");
});

/**
 * A draft never reaches the Decision Log (ADR-0070), so the log says how many
 * are waiting for this person and links to the Inbox, where the draft is
 * listed. The drafts here are ones an agent logged: no meeting, status OPEN.
 * A second one in another workspace proves the link narrows the Inbox.
 */
test("Decision Log: points the reviewer at drafts waiting in the Inbox", async ({ page }) => {
  loadDevEnvOrThrow();
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient();
  const stamp = Date.now();
  const statement = `E2E: agent draft the log points at (${stamp})`;
  const elsewhere = `E2E: agent draft in another workspace (${stamp})`;
  const logAgentDraft = async (workspaceSlug: string, text: string) => {
    const workspace = await db.workspace.findUniqueOrThrow({
      where: { slug: workspaceSlug },
      select: { id: true },
    });
    await db.$transaction(async (tx) => {
      const counter = await tx.workspace.update({
        where: { id: workspace.id },
        data: { decisionCounter: { increment: 1 } },
        select: { decisionCounter: true },
      });
      await tx.decision.create({
        data: {
          workspaceId: workspace.id,
          number: counter.decisionCounter,
          statement: text,
          status: "OPEN",
          reviewState: "DRAFT",
          source: "AGENT",
          createdById: fixture.userId,
        },
      });
    });
  };
  try {
    await logAgentDraft(fixture.workspaceSlug, statement);
    await logAgentDraft(fixture.otherWorkspaceSlug, elsewhere);

    await page.goto(fixture.decisionsUrl);
    // Wait for the list itself: a count of zero means nothing before it loads.
    const decisionRows = page.locator('a.dec-row[data-kind="decision"]');
    await expect(decisionRows.filter({ hasText: fixture.decisionLabel })).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    // The draft itself stays out of the log.
    await expect(decisionRows.filter({ hasText: statement })).toHaveCount(0);
    const pointer = page.getByRole("link", { name: /draft decisions? (is|are) waiting for your review/ });
    await expect(pointer).toBeVisible();
    await attachScreenshot(page, "decision-log-drafts-pointer");

    await pointer.click();
    // First hit on the Inbox route compiles it.
    await expect(page).toHaveURL(/\/inbox\?tab=waiting&workspace=/, { timeout: FIRST_PAINT_TIMEOUT });
    await expect(page.getByRole("tab", { name: /Waiting on me/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText(statement)).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
    // Narrowed to this workspace: the other workspace's draft is not listed
    // here, and is once the filter is cleared.
    await expect(page.getByText(elsewhere)).toHaveCount(0);
    await page.goto("/inbox?tab=waiting");
    await expect(page.getByText(elsewhere)).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
  } finally {
    // By their unique statements, never by a captured id.
    await db.decision.deleteMany({ where: { statement: { in: [statement, elsewhere] } } });
    await db.$disconnect();
  }
});

/**
 * An agent's draft is in no list but the Inbox's and writes no activity
 * event, so its reviewer is notified (ADR-0070). The fixture user's
 * Assistant logs an open question through the API, as an agent does; the
 * fixture user finds the notification in their Inbox, opens the draft from
 * it, and confirming the draft marks the notification read.
 */
test("Agent draft: the agent's owner is notified, and confirming it clears the notification", async ({
  page,
  playwright,
  baseURL,
}) => {
  loadDevEnvOrThrow();
  const { PrismaClient } = await import("@prisma/client");
  const { generateJWT } = await import("../src/server/utils/jwt");
  const db = new PrismaClient();
  const statement = `E2E: draft the Assistant logged (${Date.now()})`;
  try {
    const [workspace, assistant] = await Promise.all([
      db.workspace.findUniqueOrThrow({ where: { slug: fixture.workspaceSlug }, select: { id: true } }),
      db.user.findUniqueOrThrow({
        where: { id: fixture.assistantUserId },
        select: { id: true, email: true, name: true, image: true },
      }),
    ]);
    // The Assistant's own credential.
    // An empty cookie jar: a session cookie would win over the bearer token.
    const asAssistant = await playwright.request.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: {
        Authorization: `Bearer ${generateJWT(assistant, { tokenType: "agent-context" })}`,
      },
    });
    const created = await asAssistant.post("/api/trpc/decision.create", {
      data: { json: { workspaceId: workspace.id, statement, status: "OPEN" } },
    });
    expect(created.status(), await created.text()).toBe(200);
    await asAssistant.dispose();

    const draft = await db.decision.findFirstOrThrow({
      where: { statement },
      select: { id: true, reviewState: true, source: true },
    });
    expect(draft).toMatchObject({ reviewState: "DRAFT", source: "AGENT" });

    // The notification is sent after the response, so wait for the row.
    const unread = () =>
      db.notification.findFirst({
        where: { userId: fixture.userId, category: "decision_draft", message: { contains: statement } },
        select: { readAt: true, title: true, deeplink: true },
      });
    await expect.poll(unread, { timeout: FIRST_PAINT_TIMEOUT }).toMatchObject({
      readAt: null,
      title: `${fixture.assistantName} logged a draft open question for you to review`,
      deeplink: `/w/${fixture.workspaceSlug}/decisions/d/${draft.id}`,
    });

    await page.goto("/inbox");
    const row = page.getByRole("link", { name: new RegExp(`${fixture.assistantName} logged a draft open question`) }).filter({
      hasText: statement,
    });
    await expect(row).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });
    await attachScreenshot(page, "inbox-agent-draft-notification");

    // The link opens the draft itself, where it is confirmed.
    await page.goto(`/w/${fixture.workspaceSlug}/decisions/d/${draft.id}`);
    await expect(page.getByText("Draft — not in the Decision Log yet")).toBeVisible({
      timeout: FIRST_PAINT_TIMEOUT,
    });
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(page.getByText("Draft — not in the Decision Log yet")).toHaveCount(0);
    await expect.poll(async () => (await unread())?.readAt ?? null).not.toBeNull();
  } finally {
    // By the unique statement, never by a captured id.
    await db.notification.deleteMany({ where: { message: { contains: statement } } });
    await db.decision.deleteMany({ where: { statement } });
    await db.$disconnect();
  }
});
