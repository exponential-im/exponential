/**
 * The morning project check: when it starts (`startDueChecks`) and what a
 * check's plan may store (`applyDriverPlan`). Mocked Prisma.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

vi.mock("~/server/services/ai/requireAi", () => ({ isAiConfigured: () => true }));

import { isCheckDue, startDueChecks } from "../schedule";
import { applyDriverPlan, MAX_QUESTIONS_PER_DAY, type DriverPlanInput } from "../plan";
import { DRIVER_DESK_SOURCE_TYPE } from "../toggle";

/* eslint-disable @typescript-eslint/no-explicit-any */
const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const DRI = "dri";
const WS = "ws";
const DESK = { id: "desk", userId: DRI, workspaceId: WS, actionId: "desk-action", lastCheckDate: null };

// Wednesday 2026-12-16, 08:15 in Berlin (07:15 UTC): 45 minutes before a 09:00 summary.
const IN_WINDOW = new Date("2026-12-16T07:15:00Z");

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) => fn(db)) as any);
  db.$queryRaw.mockResolvedValue([] as any);
});

describe("isCheckDue", () => {
  it("is due 60 to 30 minutes before the summary time, local", () => {
    expect(isCheckDue(IN_WINDOW, "Europe/Berlin", "09:00")).toBe(true);
    expect(isCheckDue(new Date("2026-12-16T06:59:00Z"), "Europe/Berlin", "09:00")).toBe(false);
    expect(isCheckDue(new Date("2026-12-16T07:30:00Z"), "Europe/Berlin", "09:00")).toBe(false);
  });

  it("reads the time in the person's zone", () => {
    // 07:15 UTC is 08:15 in Berlin but 07:15 in UTC: not due for a UTC 09:00 summary.
    expect(isCheckDue(IN_WINDOW, "UTC", "09:00")).toBe(false);
    expect(isCheckDue(IN_WINDOW, "UTC", "08:00")).toBe(true);
  });

  it("is never due on a weekend", () => {
    expect(isCheckDue(new Date("2026-12-19T07:15:00Z"), "Europe/Berlin", "09:00")).toBe(false);
    expect(isCheckDue(new Date("2026-12-20T07:15:00Z"), "Europe/Berlin", "09:00")).toBe(false);
  });

  it("uses 09:00 when no summary time is set", () => {
    expect(isCheckDue(IN_WINDOW, "Europe/Berlin", null)).toBe(true);
  });
});

describe("startDueChecks", () => {
  beforeEach(() => {
    db.projectDriver.findMany.mockResolvedValue([
      { enabledById: DRI, project: { driId: DRI, workspaceId: WS } },
    ] as any);
    db.projectDriverDesk.findMany.mockResolvedValue([DESK] as any);
    db.notificationPreference.findMany.mockResolvedValue([
      { userId: DRI, timezone: null, dailySummaryTime: "09:00" },
    ] as any);
    db.user.findMany.mockResolvedValue([{ id: DRI, timezone: "Europe/Berlin" }] as any);
    db.assistant.findFirst.mockResolvedValue({ externalAgentId: "agent" } as any);
    db.externalAgent.findFirst.mockResolvedValue({ id: "agent" } as any);
    db.agentRun.create.mockResolvedValue({ id: "run", agentId: "agent", executor: "MASTRA" } as any);
  });

  it("claims the day and starts one hosted check", async () => {
    db.projectDriverDesk.updateMany.mockResolvedValue({ count: 1 });
    const res = await startDueChecks(db, IN_WINDOW);
    expect(db.projectDriverDesk.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lastCheckDate: "2026-12-16" } }),
    );
    expect(db.agentRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionId: "desk-action", executor: "MASTRA", requestedById: DRI }),
      }),
    );
    expect(res.started).toHaveLength(1);
  });

  it("starts nothing when a concurrent tick won the claim", async () => {
    db.projectDriverDesk.updateMany.mockResolvedValue({ count: 0 });
    const res = await startDueChecks(db, IN_WINDOW);
    expect(db.agentRun.create).not.toHaveBeenCalled();
    expect(res.skipped).toEqual(["desk"]);
  });

  it("starts nothing a second time on one day", async () => {
    db.projectDriverDesk.findMany.mockResolvedValue([{ ...DESK, lastCheckDate: "2026-12-16" }] as any);
    await startDueChecks(db, IN_WINDOW);
    expect(db.projectDriverDesk.updateMany).not.toHaveBeenCalled();
  });

  it("ignores a driver whose project changed DRI", async () => {
    db.projectDriver.findMany.mockResolvedValue([
      { enabledById: DRI, project: { driId: "someone-else", workspaceId: WS } },
    ] as any);
    const res = await startDueChecks(db, IN_WINDOW);
    expect(db.projectDriverDesk.findMany).not.toHaveBeenCalled();
    expect(res.started).toEqual([]);
  });

  it("does not claim a desk that beforeStart holds", async () => {
    const res = await startDueChecks(db, IN_WINDOW, { beforeStart: () => Promise.resolve(false) });
    expect(db.projectDriverDesk.updateMany).not.toHaveBeenCalled();
    expect(res.held).toEqual(["desk"]);
  });
});

describe("applyDriverPlan", () => {
  const run = { id: "run", actionId: "desk-action" };
  const NOW = new Date("2026-12-16T08:00:00Z");
  const project = (over: Partial<DriverPlanInput["projects"][number]> = {}) => ({
    projectId: "p1",
    nextMove: "Send the offer",
    waitingOn: "DRI" as const,
    wakeUpDate: "2026-12-18",
    ...over,
  });
  const question = (rank: number) => ({ projectId: "p1", text: `Q rank ${rank}`, recommendation: "Yes", rank });

  beforeEach(() => {
    db.action.findUnique.mockResolvedValue({ sourceType: DRIVER_DESK_SOURCE_TYPE } as any);
    db.projectDriverDesk.findUnique.mockResolvedValue(DESK as any);
    db.notificationPreference.findFirst.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue({ timezone: "UTC" } as any);
    db.project.findMany.mockResolvedValue([{ id: "p1" }] as any);
    db.driverQuestion.count.mockResolvedValue(0);
    db.driverQuestion.aggregate.mockResolvedValue({ _max: { number: 13 } } as any);
  });

  it("stores the next move, who it waits on and the wake-up date", async () => {
    const res = await applyDriverPlan(db, run, { projects: [project()], questions: [] }, NOW);
    expect(db.projectDriver.update).toHaveBeenCalledWith({
      where: { projectId: "p1" },
      data: { nextMove: "Send the offer", waitingOn: "DRI", waitingOnUserId: null, waitingOnText: null },
    });
    expect(db.project.update).toHaveBeenCalledWith({
      where: { id: "p1" },
      data: { nextActionDate: new Date("2026-12-18T00:00:00.000Z") },
    });
    expect(res.projectsStored).toBe(1);
  });

  it("refuses a run that is not a project check", async () => {
    db.action.findUnique.mockResolvedValue({ sourceType: null } as any);
    await expect(applyDriverPlan(db, run, { projects: [project()], questions: [] }, NOW)).rejects.toThrow(
      /only in a project check/,
    );
  });

  it("refuses a project the desk does not drive", async () => {
    await expect(
      applyDriverPlan(db, run, { projects: [project({ projectId: "p2" })], questions: [] }, NOW),
    ).rejects.toThrow(/not a project you drive/);
    expect(db.projectDriver.update).not.toHaveBeenCalled();
  });

  it("refuses a wake-up date today or more than 30 days ahead", async () => {
    await expect(
      applyDriverPlan(db, run, { projects: [project({ wakeUpDate: "2026-12-16" })], questions: [] }, NOW),
    ).rejects.toThrow(/wake-up date/);
    await expect(
      applyDriverPlan(db, run, { projects: [project({ wakeUpDate: "2027-01-16" })], questions: [] }, NOW),
    ).rejects.toThrow(/wake-up date/);
  });

  it("numbers questions after the person's highest label and drops the fourth, lowest rank first", async () => {
    const res = await applyDriverPlan(
      db,
      run,
      { projects: [], questions: [question(4), question(2), question(1), question(3)] },
      NOW,
    );
    expect(res.questionNumbers).toEqual([14, 15, 16]);
    expect(res.questionsDropped).toBe(1);
    const texts = db.driverQuestion.create.mock.calls.map((c) => (c[0].data as { text: string }).text);
    expect(texts).toEqual(["Q rank 1", "Q rank 2", "Q rank 3"]);
  });

  it(`counts questions already asked today, over all desks (at most ${MAX_QUESTIONS_PER_DAY})`, async () => {
    db.driverQuestion.count.mockResolvedValue(2);
    const res = await applyDriverPlan(db, run, { projects: [], questions: [question(1), question(2)] }, NOW);
    expect(res.questionNumbers).toEqual([14]);
    expect(res.questionsDropped).toBe(1);
    expect(db.driverQuestion.count).toHaveBeenCalledWith({
      where: { userId: DRI, askedAt: { gte: new Date("2026-12-16T00:00:00.000Z") } },
    });
  });
});
