import { describe, it, expect, vi } from "vitest";

// The pure helpers under test sit beside postRunQuestion, whose comment
// writer pulls in the db module; keep that out of a pure test.
vi.mock("~/server/services/actions/comments", () => ({ createActionComment: vi.fn() }));
const followUpMock = vi.hoisted(() => vi.fn());
vi.mock("~/server/services/matrixRoomRelay/followUpRun", () => ({ startRoomFollowUpRun: followUpMock }));
vi.mock("~/server/services/matrixRoomRelay/outbox", () => ({ recordRoomRunChange: vi.fn() }));
vi.mock("../events", () => ({ tryAppendRunEvent: vi.fn() }));

import { mockDeep } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import { createActionComment } from "~/server/services/actions/comments";
import { mentionLabel, postRunQuestion, resolveRunQuestionRecipient } from "../question";

describe("postRunQuestion", () => {
  const run = { id: "run-1", actionId: "action-1", requestedById: "ada", agent: { ownerId: "ada" } };

  it("starts the follow-up run for mentions the run did not read (Matrix room relay V2)", async () => {
    const db = mockDeep<PrismaClient>();
    db.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);
    db.user.findUniqueOrThrow.mockResolvedValue({ id: "ada", name: "Ada" } as never);
    vi.mocked(createActionComment).mockResolvedValue({ id: "c-1" } as never);
    await postRunQuestion(db, { run, authorId: "shadow-1", question: "Room A or B?" });
    expect(followUpMock).toHaveBeenCalledWith(db, "run-1");
  });

  it("starts nothing when a cancel won", async () => {
    followUpMock.mockClear();
    const db = mockDeep<PrismaClient>();
    db.agentRun.updateMany.mockResolvedValue({ count: 0 } as never);
    expect(await postRunQuestion(db, { run, authorId: "shadow-1", question: "?" })).toBeNull();
    expect(followUpMock).not.toHaveBeenCalled();
  });
});

describe("resolveRunQuestionRecipient", () => {
  it("is the person who assigned the Action", () => {
    expect(resolveRunQuestionRecipient({ requestedById: "assigner-1", agent: { ownerId: "owner-1" } })).toBe(
      "assigner-1",
    );
  });

  it("falls back to the agent's owner when no person assigned it (an agent reassigned, or a duty)", () => {
    expect(resolveRunQuestionRecipient({ requestedById: null, agent: { ownerId: "owner-1" } })).toBe("owner-1");
  });
});

describe("mentionLabel", () => {
  it("strips the characters that would break the @[Name](id) parser", () => {
    expect(mentionLabel("James [Ops] (he)")).toBe("James Ops he");
  });

  it("falls back when the name is missing or empty once stripped", () => {
    expect(mentionLabel(null)).toBe("there");
    expect(mentionLabel("[]()")).toBe("there");
  });
});
