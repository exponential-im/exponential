/**
 * Saying no to an extracted draft, with a reason. The Reject and discard
 * buttons still work in one click; the caret beside each offers a reason,
 * which is kept for the extractor to learn from (`Decision.rejectionReason`,
 * `DiscardedActionDraft`).
 *
 * Each test makes a meeting of its own in the dev-fixture workspace rather
 * than adding drafts to the seeded standup: other specs count that meeting's
 * drafts, and the suite runs files in parallel.
 */
import { test as base, expect } from "@playwright/test";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "crypto";
import { loadDevEnvOrThrow } from "../scripts/dev-fixture/env";
import { loadFixture } from "./fixture-data";

/** First hit on a `next dev` route pays compile + fetch; anchor once, generously. */
const FIRST_PAINT_TIMEOUT = 60_000;

const fixture = loadFixture();

interface DraftMeeting {
  db: PrismaClient;
  id: string;
  userId: string;
  decision: string;
  action: string;
}

const test = base.extend<{ meeting: DraftMeeting }>({
  // eslint-disable-next-line no-empty-pattern
  meeting: async ({}, provide) => {
    loadDevEnvOrThrow();
    const { PrismaClient: Client } = await import("@prisma/client");
    const db = new Client();
    const tag = randomUUID().slice(0, 8);
    const decision = `The retro moves to Thursdays (${tag})`;
    const action = `Book the retro room (${tag})`;

    const workspace = await db.workspace.findUniqueOrThrow({
      where: { slug: fixture.workspaceSlug },
      select: { id: true },
    });
    const meeting = await db.transcriptionSession.create({
      data: {
        sessionId: `e2e-reject-reasons-${tag}`,
        title: `Reject reasons ${tag}`,
        meetingDate: new Date(),
        userId: fixture.userId,
        workspaceId: workspace.id,
        transcription: "Dev Fixture: The retro moves to Thursdays.\nPat Reviewer: I'll book the retro room.",
        processedAt: new Date(),
      },
      select: { id: true },
    });

    try {
      await db.$transaction(async (tx) => {
        // The label comes from the workspace sequence, as for a real draft.
        const { decisionCounter } = await tx.workspace.update({
          where: { id: workspace.id },
          data: { decisionCounter: { increment: 1 } },
          select: { decisionCounter: true },
        });
        await tx.decision.create({
          data: {
            workspaceId: workspace.id,
            number: decisionCounter,
            statement: decision,
            status: "ACCEPTED",
            reviewState: "DRAFT",
            source: "MEETING",
            createdById: fixture.userId,
            transcriptionSessionId: meeting.id,
          },
        });
        await tx.action.create({
          data: { name: action, status: "DRAFT", createdById: fixture.userId, transcriptionSessionId: meeting.id },
        });
      });
      await provide({ db, id: meeting.id, userId: fixture.userId, decision, action });
    } finally {
      // Scoped to this meeting. `meeting.id` is always set here: Prisma reads
      // an undefined filter as "every row", so never clean up by an id that a
      // failed setup could leave unassigned.
      await db.decision.deleteMany({ where: { transcriptionSessionId: meeting.id } });
      await db.action.deleteMany({ where: { transcriptionSessionId: meeting.id } });
      await db.transcriptionSession.delete({ where: { id: meeting.id } });
      await db.$disconnect();
    }
  },
});

test("a draft decision is rejected with a reason, which is stored", async ({ page, meeting }) => {
  await page.goto(`/recording/${meeting.id}?tab=outputs`);
  const draft = page.getByTestId("draft-decision").filter({ hasText: meeting.decision });
  await expect(draft).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

  // One click still rejects without a reason; the caret is the optional why.
  await expect(draft.getByRole("button", { name: "Reject", exact: true })).toBeVisible();
  await draft.getByRole("button", { name: "Reject with a reason" }).click();
  await expect(page.getByText("Reject because…")).toBeVisible();
  await page.getByRole("menuitem", { name: "It's a task, not a decision" }).click();

  await expect(draft).toHaveCount(0);
  const stored = await meeting.db.decision.findFirstOrThrow({
    where: { transcriptionSessionId: meeting.id },
    select: { reviewState: true, rejectionReason: true },
  });
  expect(stored).toEqual({ reviewState: "REJECTED", rejectionReason: "task" });
});

test("a draft action is discarded with a reason, and what was discarded is kept", async ({ page, meeting }) => {
  await page.goto(`/recording/${meeting.id}?tab=outputs`);
  await expect(page.getByText(meeting.action, { exact: true })).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT });

  await page.getByRole("button", { name: "Discard draft action with a reason" }).click();
  await expect(page.getByText("Discard because…")).toBeVisible();
  await page.getByRole("menuitem", { name: "Too vague to act on" }).click();

  await expect(page.getByText(meeting.action, { exact: true })).toHaveCount(0);
  // The draft row goes; the log keeps its name, the reason and who said no.
  expect(await meeting.db.action.count({ where: { transcriptionSessionId: meeting.id } })).toBe(0);
  const log = await meeting.db.discardedActionDraft.findMany({ where: { transcriptionSessionId: meeting.id } });
  expect(log).toHaveLength(1);
  expect(log[0]).toMatchObject({ name: meeting.action, reason: "vague", discardedById: meeting.userId });
});
