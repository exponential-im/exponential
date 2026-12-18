/**
 * Project driver questions: in the Daily summary (first, only when there are
 * any, with a reply context) and answered by the DRI. Mocked Prisma.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

vi.mock("~/server/services/ai/requireAi", () => ({ isAiConfigured: () => true }));
const checkDriverAllowance = vi.fn();
vi.mock("../allowance", () => ({
  checkDriverAllowance: (...args: unknown[]) => checkDriverAllowance(...args) as unknown,
}));

import {
  answerQuestion,
  loadOpenQuestions,
  MAX_REMINDERS,
  recordShown,
  renderQuestionsAgentContext,
} from "../questions";
import {
  DAILY_SUMMARY_HEADINGS,
  DRIVER_PAUSED_LINE,
  DRIVER_QUESTIONS_HEADING,
  renderDailySummaryMarkdown,
  renderDailySummaryPlainText,
} from "~/server/services/notifications/emit/dailySummary/render";
import type {
  DailySummaryDigest,
  DailySummaryDriverQuestion,
} from "~/server/services/notifications/emit/dailySummary/types";

/* eslint-disable @typescript-eslint/no-explicit-any */
const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

const digest: DailySummaryDigest = {
  firstName: "James",
  yesterday: [],
  todayMeetings: [],
  todaysActions: [],
  overdueActions: [],
  overdueCount: 0,
  todayUrl: "https://app.test/today",
  cycles: [],
};
const q14: DailySummaryDriverQuestion = {
  id: "q14",
  label: "Q14",
  projectName: "Syntromaniak",
  text: "Do we sell hosting in service contracts?",
  recommendation: "Yes.",
  parkProposed: false,
  url: "https://app.test/w/s/projects/syn-p1",
};

describe("Daily summary with driver questions", () => {
  it("puts the questions first, with label, project link and recommendation", () => {
    const md = renderDailySummaryMarkdown({ ...digest, driverQuestions: [q14] });
    const lines = md.split("\n");
    const heading = lines.indexOf(`**${DRIVER_QUESTIONS_HEADING}**`);
    expect(heading).toBeGreaterThan(0);
    expect(heading).toBeLessThan(lines.findIndex((l) => l.includes(DAILY_SUMMARY_HEADINGS.yesterday)));
    expect(md).toContain(
      "- **Q14**, [Syntromaniak](https://app.test/w/s/projects/syn-p1): Do we sell hosting in service contracts? I suggest: Yes.",
    );
  });

  it("prints the bare URL under the line in plain text", () => {
    const text = renderDailySummaryPlainText({ ...digest, driverQuestions: [q14] });
    expect(text).toContain("• Q14, Syntromaniak: Do we sell hosting in service contracts? I suggest: Yes.");
    expect(text).toContain("   https://app.test/w/s/projects/syn-p1");
  });

  it("proposes to park a question shown three times", () => {
    const md = renderDailySummaryMarkdown({ ...digest, driverQuestions: [{ ...q14, parkProposed: true }] });
    expect(md).toContain("Park this? Reply Q14 park.");
  });

  it("says when the allowance paused the driver, and not otherwise", () => {
    expect(renderDailySummaryPlainText({ ...digest, driverPaused: true })).toContain(DRIVER_PAUSED_LINE);
    expect(renderDailySummaryPlainText(digest)).not.toContain(DRIVER_PAUSED_LINE);
  });

  it("leaves the section out when there are no questions", () => {
    expect(renderDailySummaryMarkdown(digest)).not.toContain(DRIVER_QUESTIONS_HEADING);
    expect(renderDailySummaryMarkdown({ ...digest, driverQuestions: [] })).not.toContain(
      DRIVER_QUESTIONS_HEADING,
    );
  });

  it("maps each label to its question for the Matrix gateway", () => {
    const ctx = renderQuestionsAgentContext([q14]);
    expect(ctx).toContain('Q14 = project "Syntromaniak": Do we sell hosting in service contracts?');
    expect(ctx).toContain("answer-driver-question");
    expect(ctx).toContain("ask which one");
    expect(renderQuestionsAgentContext([])).toBeNull();
  });
});

describe("recordShown", () => {
  beforeEach(() => mockReset(db));

  it("counts one showing of each waiting question", async () => {
    await recordShown(db, ["a", "b"]);
    expect(db.driverQuestion.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["a", "b"] }, status: { in: ["OPEN", "PARK_PROPOSED"] } },
      data: { timesShown: { increment: 1 } },
    });
  });

  it(`proposes to park a question shown ${MAX_REMINDERS} times without an answer`, async () => {
    await recordShown(db, ["a"]);
    expect(db.driverQuestion.updateMany).toHaveBeenLastCalledWith({
      where: { id: { in: ["a"] }, status: "OPEN", timesShown: { gte: MAX_REMINDERS } },
      data: { status: "PARK_PROPOSED" },
    });
  });

  it("does nothing for no questions", async () => {
    await recordShown(db, []);
    expect(db.driverQuestion.updateMany).not.toHaveBeenCalled();
  });
});

describe("loadOpenQuestions", () => {
  beforeEach(() => {
    mockReset(db);
    db.driverQuestion.findMany.mockResolvedValue([]);
  });

  it("as reminders, stops after the park proposal was shown once", async () => {
    await loadOpenQuestions(db, "dri", { reminders: true });
    expect(db.driverQuestion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "dri",
          OR: [{ status: "OPEN" }, { status: "PARK_PROPOSED", timesShown: { lte: MAX_REMINDERS } }],
        },
      }),
    );
  });

  it("for Waiting on me, lists every waiting question", async () => {
    await loadOpenQuestions(db, "dri");
    expect(db.driverQuestion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "dri", status: { in: ["OPEN", "PARK_PROPOSED"] } } }),
    );
  });
});

describe("answerQuestion", () => {
  beforeEach(() => {
    mockReset(db);
    checkDriverAllowance.mockReset();
    checkDriverAllowance.mockResolvedValue(true);
    db.driverQuestion.findUnique.mockResolvedValue({
      id: "q14",
      status: "OPEN",
      projectId: "p1",
      project: { workspaceId: "ws" },
    } as any);
    db.driverQuestion.updateMany.mockResolvedValue({ count: 1 });
    db.projectDriverDesk.findUnique.mockResolvedValue({ actionId: "desk-action" } as any);
    db.assistant.findFirst.mockResolvedValue({ externalAgentId: "agent" } as any);
    db.externalAgent.findFirst.mockResolvedValue({ id: "agent" } as any);
    db.agentRun.create.mockResolvedValue({ id: "run", agentId: "agent", executor: "MASTRA" } as any);
  });

  it("looks the question up among the caller's own", async () => {
    await answerQuestion(db, "dri", { number: 14, answer: "yes" });
    expect(db.driverQuestion.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_number: { userId: "dri", number: 14 } } }),
    );
  });

  it("refuses a number the caller was never asked", async () => {
    db.driverQuestion.findUnique.mockResolvedValue(null);
    await expect(answerQuestion(db, "someone", { number: 14, answer: "yes" })).rejects.toThrow(/no question Q14/);
  });

  it("sets ANSWERED and starts a hosted check on the project's desk at once", async () => {
    const res = await answerQuestion(db, "dri", { number: 14, answer: " yes " });
    expect(db.driverQuestion.updateMany).toHaveBeenCalledWith({
      where: { id: "q14", status: { in: ["OPEN", "PARK_PROPOSED"] } },
      data: expect.objectContaining({ status: "ANSWERED", answer: "yes" }),
    });
    expect(db.agentRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionId: "desk-action", executor: "MASTRA", requestedById: "dri" }),
      }),
    );
    expect(res).toMatchObject({ status: "ANSWERED", run: { id: "run" } });
  });

  it("records the answer but starts no check when the allowance is used up", async () => {
    checkDriverAllowance.mockResolvedValue(false);
    const res = await answerQuestion(db, "dri", { number: 14, answer: "yes" });
    expect(res).toMatchObject({ status: "ANSWERED", run: null });
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });

  it("refuses a second answer", async () => {
    db.driverQuestion.updateMany.mockResolvedValue({ count: 0 });
    await expect(answerQuestion(db, "dri", { number: 14, answer: "no" })).rejects.toThrow(/already/);
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });

  it("parks a question proposed for parking and starts nothing", async () => {
    db.driverQuestion.findUnique.mockResolvedValue({
      id: "q14",
      status: "PARK_PROPOSED",
      projectId: "p1",
      project: { workspaceId: "ws" },
    } as any);
    const res = await answerQuestion(db, "dri", { number: 14, answer: "park" });
    expect(res.status).toBe("PARKED");
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });
});
