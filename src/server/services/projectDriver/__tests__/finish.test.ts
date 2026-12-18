/**
 * The end of a project check: its questions go out as their own message when
 * the Daily summary is off or already sent, and wait for the summary
 * otherwise. Mocked Prisma; the notification emit is mocked.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

const emitNotification = vi.fn();
vi.mock("~/server/services/notifications/emit/emitNotification", () => ({
  emitNotification: (...args: unknown[]) => emitNotification(...args) as unknown,
}));
vi.mock("~/server/services/ai/requireAi", () => ({ isAiConfigured: () => true }));

import { onDriverCheckFinished } from "../finish";

/* eslint-disable @typescript-eslint/no-explicit-any */
const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const DRI = "dri";
const RUN = {
  id: "run",
  status: "SUCCEEDED",
  actionId: "desk-action",
  finishedAt: new Date("2026-12-16T10:00:00Z"),
  agent: { id: "agent" },
};
const NOW = new Date("2026-12-16T10:00:00Z");

function summary(opts: { on: boolean; sent: boolean }) {
  db.notificationPreference.findFirst.mockResolvedValue({
    timezone: null,
    dailySummaryTime: "09:00",
    dailySummary: opts.on,
    enabled: true,
  } as any);
  // Sent before this check recorded its questions (askedAt = NOW).
  db.notification.findUnique.mockResolvedValue(
    opts.sent ? ({ id: "n", createdAt: new Date("2026-12-16T09:00:00Z") } as any) : null,
  );
}

/** Today's failed desk runs; no check succeeded today. */
function failedRuns(n: number) {
  db.agentRun.count.mockImplementation((async (args: any) => (args?.where?.status === "SUCCEEDED" ? 0 : n)) as any);
}

beforeEach(() => {
  mockReset(db);
  emitNotification.mockReset();
  // A new notification: the pipeline runs onCreated for the recipient.
  emitNotification.mockImplementation(async (input: { onCreated?: (id: string) => Promise<void> }) => {
    await input.onCreated?.(DRI);
    return [DRI];
  });
  db.projectDriverDesk.findUnique.mockResolvedValue({
    id: "desk",
    userId: DRI,
    workspaceId: "ws",
    actionId: "desk-action",
    lastCheckDate: "2026-12-16",
    failedDays: 0,
  } as any);
  db.user.findUnique.mockResolvedValue({ timezone: "UTC" } as any);
  db.driverQuestion.count.mockResolvedValue(1);
  db.driverQuestion.findFirst.mockResolvedValue({ askedAt: NOW } as any);
  db.driverQuestion.findMany.mockResolvedValue([
    {
      id: "q14",
      number: 14,
      text: "Sell hosting?",
      recommendation: "Yes.",
      status: "OPEN",
      askedAt: NOW,
      sourceRunId: "run",
      project: { id: "p1", name: "Syntromaniak", slug: "syn", workspace: { slug: "s" } },
    },
    {
      id: "q13",
      number: 13,
      text: "Older question",
      recommendation: "No.",
      status: "OPEN",
      askedAt: NOW,
      sourceRunId: "earlier-run",
      project: { id: "p1", name: "Syntromaniak", slug: "syn", workspace: { slug: "s" } },
    },
  ] as any);
});

describe("onDriverCheckFinished", () => {
  it("stamps lastCheckedAt on the desk's driven projects", async () => {
    summary({ on: true, sent: false });
    await onDriverCheckFinished(db, RUN, NOW);
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lastCheckedAt: RUN.finishedAt } }),
    );
  });

  it("leaves the questions for the summary when it is on and not yet sent", async () => {
    summary({ on: true, sent: false });
    await onDriverCheckFinished(db, RUN, NOW);
    expect(emitNotification).not.toHaveBeenCalled();
  });

  it("does not count a showing when the message was already sent", async () => {
    summary({ on: true, sent: true });
    emitNotification.mockResolvedValue([DRI]);
    await onDriverCheckFinished(db, RUN, NOW);
    expect(emitNotification).toHaveBeenCalledTimes(1);
    expect(db.driverQuestion.updateMany).not.toHaveBeenCalled();
  });

  it("starts a follow-up check for an answer that came in while the check ran", async () => {
    summary({ on: true, sent: false });
    db.driverQuestion.count.mockResolvedValue(1);
    await onDriverCheckFinished(db, { ...RUN, startedAt: new Date("2026-12-16T09:50:00Z") }, NOW);
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lastCheckedAt: new Date("2026-12-16T09:50:00Z") } }),
    );
    expect(db.agentRun.create.mock.calls.length + db.externalAgent.findFirst.mock.calls.length).toBeGreaterThan(0);
  });

  it("sends this check's questions alone when the summary was already sent", async () => {
    summary({ on: true, sent: true });
    await onDriverCheckFinished(db, RUN, NOW);
    expect(emitNotification).toHaveBeenCalledTimes(1);
    const subject = emitNotification.mock.calls[0]![0].subject;
    expect(subject).toMatchObject({ kind: "driver_questions", userId: DRI, periodKey: "2026-12-16:run" });
    expect(subject.markdown).toContain("**Q14**");
    expect(subject.markdown).not.toContain("Q13");
    expect(db.driverQuestion.updateMany).toHaveBeenCalled();
    expect(subject.agentContext).toContain("Q14 =");
    expect(db.driverQuestion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ["q14"] } }) }),
    );
  });

  it("sends them alone when the summary is off", async () => {
    summary({ on: false, sent: false });
    await onDriverCheckFinished(db, RUN, NOW);
    expect(emitNotification).toHaveBeenCalledTimes(1);
  });

  it("does not count a showing when the message reached nobody", async () => {
    summary({ on: false, sent: false });
    emitNotification.mockResolvedValue([]);
    await onDriverCheckFinished(db, RUN, NOW);
    expect(db.driverQuestion.updateMany).not.toHaveBeenCalled();
  });

  it("sends nothing for a check that asked nothing", async () => {
    summary({ on: false, sent: false });
    db.driverQuestion.count.mockResolvedValue(0);
    await onDriverCheckFinished(db, RUN, NOW);
    expect(emitNotification).not.toHaveBeenCalled();
  });
});

describe("a check that ran past the summary", () => {
  it("does not send questions the summary already showed", async () => {
    summary({ on: true, sent: true });
    db.driverQuestion.count.mockResolvedValue(0); // none left with no showing
    await onDriverCheckFinished(db, RUN, NOW);
    expect(emitNotification).not.toHaveBeenCalled();
  });

  it("sends only the questions the summary left out", async () => {
    summary({ on: true, sent: true });
    db.driverQuestion.findMany.mockResolvedValue([
      { id: "q14", number: 14, text: "Shown", recommendation: "Yes.", status: "OPEN", askedAt: NOW, timesShown: 1, sourceRunId: "run", project: { id: "p1", name: "P", slug: "p", workspace: { slug: "s" } } },
      { id: "q15", number: 15, text: "Left out", recommendation: "No.", status: "OPEN", askedAt: NOW, timesShown: 0, sourceRunId: "run", project: { id: "p1", name: "P", slug: "p", workspace: { slug: "s" } } },
    ] as any);
    await onDriverCheckFinished(db, RUN, NOW);
    const markdown = emitNotification.mock.calls[0]![0].subject.markdown as string;
    expect(markdown).toContain("**Q15**");
    expect(markdown).not.toContain("Q14");
  });
});

describe("a failed project check", () => {
  const FAILED = { ...RUN, status: "FAILED" };

  beforeEach(() => {
    summary({ on: true, sent: false });
    db.externalAgent.findFirst.mockResolvedValue({ id: "agent" } as any);
    db.agentRun.create.mockResolvedValue({ id: "retry", agentId: "agent", executor: "MASTRA" } as any);
  });

  it("tries one more time on that day, on the hosted Assistant", async () => {
    failedRuns(1);
    await onDriverCheckFinished(db, FAILED, NOW);
    expect(db.agentRun.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ actionId: "desk-action", executor: "MASTRA" }) }),
    );
    expect(db.projectDriverDesk.update).not.toHaveBeenCalled();
  });

  it("counts the day as failed when the retry fails too, and does not retry again", async () => {
    failedRuns(2);
    db.projectDriverDesk.update.mockResolvedValue({ failedDays: 1 } as any);
    await onDriverCheckFinished(db, FAILED, NOW);
    expect(db.agentRun.create).not.toHaveBeenCalled();
    expect(db.projectDriverDesk.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { failedDays: { increment: 1 } } }),
    );
    expect(emitNotification).not.toHaveBeenCalled();
  });

  it("ignores a failure on a day whose check already succeeded", async () => {
    db.agentRun.count.mockResolvedValue(1);
    await onDriverCheckFinished(db, FAILED, NOW);
    expect(db.agentRun.create).not.toHaveBeenCalled();
    expect(db.projectDriverDesk.update).not.toHaveBeenCalled();
  });

  it("tells the DRI after three failed days in a row", async () => {
    failedRuns(2);
    db.projectDriverDesk.update.mockResolvedValue({ failedDays: 3 } as any);
    await onDriverCheckFinished(db, FAILED, NOW);
    expect(emitNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: { workspaceId: "ws", recipientUserId: DRI, reason: "check_failed", eventKey: "2026-12-16" },
      }),
    );
  });

  it("ignores a failure on a day without a scheduled check", async () => {
    db.projectDriverDesk.findUnique.mockResolvedValue({
      id: "desk",
      userId: DRI,
      workspaceId: "ws",
      actionId: "desk-action",
      lastCheckDate: "2026-12-15",
      failedDays: 0,
    } as any);
    await onDriverCheckFinished(db, FAILED, NOW);
    expect(db.agentRun.create).not.toHaveBeenCalled();
    expect(db.projectDriverDesk.update).not.toHaveBeenCalled();
  });

  it("resets the count after a check succeeds", async () => {
    db.projectDriverDesk.findUnique.mockResolvedValue({
      id: "desk",
      userId: DRI,
      workspaceId: "ws",
      actionId: "desk-action",
      lastCheckDate: "2026-12-16",
      failedDays: 2,
    } as any);
    db.driverQuestion.count.mockResolvedValue(0);
    await onDriverCheckFinished(db, RUN, NOW);
    expect(db.projectDriverDesk.update).toHaveBeenCalledWith({ where: { id: "desk" }, data: { failedDays: 0 } });
  });
});
