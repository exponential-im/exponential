/**
 * Who can see a meeting (ADR-0092). The Add Meeting modal carries the same
 * Share list as the Share popover: a meeting can be restricted to its creator
 * and the people named before it exists, and the meeting page then shows and
 * changes the same list.
 */
import { test, expect } from "@playwright/test";
import { loadFixture } from "./fixture-data";

const fixture = loadFixture();

const FIRST_PAINT_TIMEOUT = 60_000;

test("a meeting is restricted and shared with one member from the Add Meeting modal", async ({ page }) => {
  const title = `Restricted 1:1 ${Date.now()}`;

  await page.goto(`/w/${fixture.workspaceSlug}/meetings`);
  await page.getByRole("button", { name: "Add Meeting" }).first().click({ timeout: FIRST_PAINT_TIMEOUT });

  const addMeeting = page.getByRole("dialog", { name: "Add Meeting" });
  await expect(addMeeting).toBeVisible();
  await addMeeting.getByLabel("Title").fill(title);
  await addMeeting.getByLabel("Transcript").fill("Me: This one is for the two of us.");

  // By default the whole workspace sees a workspace meeting.
  const visibility = addMeeting.getByTestId("new-meeting-share-list");
  await expect(visibility.getByText("Who can see this meeting")).toBeVisible();
  await expect(visibility.getByText(`Everyone in ${fixture.workspaceName}`)).toBeVisible();

  // "Only me": restrict with nobody listed.
  await visibility.getByText("Restrict to people listed").click();
  await expect(visibility.getByText("Only people listed")).toBeVisible();
  await expect(visibility.getByText("Nobody else can see this meeting yet.")).toBeVisible();

  // Then share it with one named member.
  await visibility.getByLabel("People to share with").click();
  await page.getByRole("option", { name: fixture.colleagueName }).click();
  await page.keyboard.press("Escape");
  await visibility.getByTestId("new-meeting-add-people-submit").click();
  await expect(visibility.getByTestId("new-meeting-grantees")).toContainText(fixture.colleagueName);
  await expect(visibility.getByText("Restricted · 2 people in all")).toBeVisible();
  await page.screenshot({ path: "e2e/.results/meeting-visibility-modal.png" });

  await addMeeting.getByRole("button", { name: "Add Meeting" }).click();
  await expect(addMeeting).toBeHidden({ timeout: FIRST_PAINT_TIMEOUT });

  // The meeting page shows the same list, saved.
  await page.getByRole("link", { name: title }).first().click({ timeout: FIRST_PAINT_TIMEOUT });
  const share = page.getByTestId("meeting-share-button");
  await expect(share).toHaveText(/Restricted/, { timeout: FIRST_PAINT_TIMEOUT });
  await share.click();

  const list = page.getByTestId("meeting-share-list");
  await expect(list.getByText("Only people listed")).toBeVisible();
  await expect(list.getByTestId("meeting-grantees")).toContainText(fixture.colleagueName);
  await expect(list.getByTestId("meeting-restrict-switch")).toBeChecked();
  await page.waitForTimeout(600);
  await page.screenshot({ path: "e2e/.results/meeting-visibility-popover.png" });

  // Lifting the restriction puts it back on workspace visibility and keeps
  // the person it was shared with.
  await list.getByText("Restrict to people listed").click();
  await expect(list.getByText(`Everyone in ${fixture.workspaceName}`)).toBeVisible();
  await expect(list.getByTestId("meeting-grantees")).toContainText(fixture.colleagueName);
  await expect(share).toHaveText(/Share/);
});
