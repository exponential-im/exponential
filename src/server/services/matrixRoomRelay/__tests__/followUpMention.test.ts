/**
 * Matrix room relay V2 (ADR-0094): a further `@zoe` mention in a thread that
 * has a Room Action becomes one comment, and the work goes on from the last
 * run. Through `acceptRoomMention`, the gateway's entry point. Mocked Prisma.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@prisma/client";

const commentMock = vi.fn();
vi.mock("~/server/services/actions/comments", () => ({
  createActionComment: (...args: unknown[]) => commentMock(...args),
}));
const createActionMock = vi.fn();
vi.mock("~/server/services/actions/createAction", () => ({
  createAction: (...args: unknown[]) => createActionMock(...args),
}));
vi.mock("~/server/services/assistant/ensureAssistant", () => ({
  ensureAssistantForUser: vi.fn().mockResolvedValue({
    assistant: { id: "asst-1", name: "Aria", externalAgentId: "agent-1" },
    created: false,
  }),
}));
const accessMock = vi.fn();
vi.mock("~/server/services/access", () => ({
  getActionAccess: (...args: unknown[]) => accessMock(...args),
  canViewAction: (access: { canView: boolean }) => access.canView,
}));
const recordMock = vi.fn().mockResolvedValue("row-1");
vi.mock("../outbox", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordRoomRunChange: (...args: unknown[]) => recordMock(...args),
}));

const { acceptRoomMention } = await import("../acceptMention");
const { formatMentionComment, mentionEventIdOf } = await import("../mentionComment");

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

const ROOM = "!team:syntro.fi";
const at = (minute: number) => new Date(Date.UTC(2026, 11, 17, 10, minute));
const message = (eventId: string, body: string, who = "bo") => ({
  eventId,
  senderMxid: `@${who}:syntro.fi`,
  senderName: who,
  body,
});
const SECOND = {
  roomId: ROOM,
  eventId: "$second",
  threadRootEventId: "$root",
  senderMxid: "@ada:syntro.fi",
  senderName: "Ada",
  body: "@zoe and for Monday?",
  threadMessages: [
    message("$root", "Friday plan?"),
    message("$first", "@zoe what is on the agenda?", "ada"),
    message("$later", "Monday is short"),
  ],
};
const PLACE = { roomId: ROOM, threadRootEventId: "$root", mentionEventId: "$second" };
const lastRun = (status: string, startedAt: Date | null = at(1)) =>
  db.agentRun.findFirst.mockResolvedValue({ id: "run-1", status, startedAt, requestedById: "ada" } as never);

beforeEach(() => {
  mockReset(db);
  commentMock.mockReset().mockResolvedValue({ id: "c-2", createdAt: at(10) });
  createActionMock.mockReset();
  recordMock.mockClear();
  accessMock.mockReset().mockResolvedValue({ canView: true });
  db.channelLink.findFirst.mockResolvedValue({ id: "link-1", workspaceId: "ws-1", projectId: "proj-1" } as never);
  db.integrationUserMapping.findFirst.mockResolvedValue({ userId: "ada" } as never);
  db.externalAgent.findUniqueOrThrow.mockResolvedValue({ shadowUserId: "shadow-aria" } as never);
  db.externalAgent.findFirst.mockResolvedValue({ executor: "LOCAL_CLI" } as never);
  db.workspace.findUnique.mockResolvedValue({ name: "Acme", members: [{ userId: "shadow-aria" }] } as never);
  db.action.findFirst.mockResolvedValue({
    id: "action-1", _count: { agentRuns: 1 }, workspace: { slug: "acme" }, project: null,
  } as never);
  db.actionComment.findMany.mockResolvedValue([]);
  db.matrixRoomOutbox.findMany.mockResolvedValue([{ mentionEventId: "$first" }] as never);
  db.agentRun.create.mockImplementation(((args: { data: { agentId: string; executor: string } }) =>
    Promise.resolve({ id: "run-2", agentId: args.data.agentId, executor: args.data.executor })) as never);
});

describe("a mention after the last run finished", () => {
  it("tracer: one comment as the sender, and a run that continues from the last one, placed on the new mention", async () => {
    lastRun("SUCCEEDED");
    const result = await acceptRoomMention(db, SECOND);

    expect(commentMock).toHaveBeenCalledTimes(1);
    const comment = commentMock.mock.calls[0]![1] as { actionId: string; authorId: string; content: string };
    expect(comment).toMatchObject({ actionId: "action-1", authorId: "ada" });
    expect(comment.content).toContain("\n\nand for Monday?\n\n");
    // Only what the thread said since the last mention.
    expect(comment.content).toContain("Monday is short");
    expect(comment.content).not.toContain("Friday plan?");
    expect(comment.content).not.toContain("what is on the agenda?");

    expect(db.agentRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        actionId: "action-1", agentId: "agent-1", requestedById: "ada", executor: "LOCAL_CLI",
        predecessorId: "run-1", wakeCommentId: "c-2",
      },
    }));
    // Its answer goes to the same thread, and its reactions on the new mention.
    expect(recordMock).toHaveBeenCalledWith(db, { runId: "run-2", kind: "queued", place: PLACE });
    expect(createActionMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "queued", actionId: "action-1", runIds: ["run-2"], dispatchHosted: false });
  });

  it("asks for a dispatcher kick when the run is hosted", async () => {
    lastRun("FAILED");
    db.externalAgent.findFirst.mockResolvedValue({ executor: "MASTRA" } as never);
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "queued", dispatchHosted: true });
  });

  it("joins the run another mention started at the same moment", async () => {
    lastRun("SUCCEEDED");
    db.agentRun.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "x" }),
    );
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "joined", reaction: "⏳" });
    expect(recordMock).not.toHaveBeenCalled();
  });
});

describe("a mention while the run waits on its owner", () => {
  beforeEach(() => {
    lastRun("WAITING_ON_OWNER");
    db.agentRun.findMany.mockResolvedValue([{ agentId: "agent-1" }] as never);
    db.externalAgent.findMany.mockResolvedValue([{ id: "agent-1", ownerId: "ada", executor: "MASTRA" }] as never);
  });

  it("resumes it through the reply path: the mention is the answer", async () => {
    const result = await acceptRoomMention(db, { ...SECOND, body: "@zoe the Lisbon one" });

    // `resumeWaitingRunsOnReply`'s own query: only a run its author may answer.
    expect(db.agentRun.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ actionId: "action-1", status: "WAITING_ON_OWNER" }),
    }));
    expect(db.agentRun.create).toHaveBeenCalledTimes(1);
    expect(db.agentRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ predecessorId: "run-1", wakeCommentId: "c-2", requestedById: "ada" }),
    }));
    expect(recordMock).toHaveBeenCalledWith(db, { runId: "run-2", kind: "queued", place: PLACE });
    expect(result).toMatchObject({ status: "queued", runIds: ["run-2"], dispatchHosted: true });
  });
});

describe("a mention while a run is live", () => {
  it.each(["RUNNING", "QUEUED"])("%s: saves the comment, returns ⏳ and starts no second run", async (status) => {
    lastRun(status);
    const result = await acceptRoomMention(db, SECOND);
    expect(commentMock).toHaveBeenCalledTimes(1);
    expect(db.agentRun.create).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: "joined", reaction: "⏳", actionId: "action-1", actionUrl: expect.stringMatching(/\/actions\/action-1$/),
    });
  });

  it("writes the comment before it reads the run, so a run that ends meanwhile cannot miss it", async () => {
    lastRun("RUNNING");
    await acceptRoomMention(db, SECOND);
    expect(commentMock.mock.invocationCallOrder[0]).toBeLessThan(db.agentRun.findFirst.mock.invocationCallOrder[0]!);
  });
});

describe("a mention the gateway sends again", () => {
  const held = { id: "c-2", createdAt: at(10), content: formatMentionComment({ ...SECOND, newMessages: [] }) };

  it("adds no second comment and no second run", async () => {
    db.actionComment.findMany.mockResolvedValue([held] as never);
    lastRun("SUCCEEDED", at(11));
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "joined" });
    expect(commentMock).not.toHaveBeenCalled();
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });

  it("adds no run when a run that was queued then read it at its start", async () => {
    db.actionComment.findMany.mockResolvedValue([held] as never);
    lastRun("SUCCEEDED", at(12));
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "joined" });
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });

  it("starts the run when the run after the comment was cancelled before it started", async () => {
    db.actionComment.findMany.mockResolvedValue([held] as never);
    lastRun("CANCELLED", null);
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "queued", runIds: ["run-2"] });
  });

  it("starts the run when the first try stopped after the comment", async () => {
    db.actionComment.findMany.mockResolvedValue([held] as never);
    lastRun("SUCCEEDED");
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "queued", runIds: ["run-2"] });
    expect(commentMock).not.toHaveBeenCalled();
  });

  it("does nothing for the mention that made the Room Action", async () => {
    lastRun("SUCCEEDED");
    expect(await acceptRoomMention(db, { ...SECOND, eventId: "$first" })).toMatchObject({ status: "joined" });
    expect(commentMock).not.toHaveBeenCalled();
    expect(db.agentRun.create).not.toHaveBeenCalled();
  });
});

describe("other cases", () => {
  it("refuses a sender who can no longer see the Room Action", async () => {
    accessMock.mockResolvedValue(null);
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "refused", reason: "forbidden" });
    expect(commentMock).not.toHaveBeenCalled();
  });

  it("queues the first run of a Room Action that has none, and keeps this mention too", async () => {
    db.agentRun.findFirst.mockResolvedValue(null);
    db.externalAgent.findMany.mockResolvedValue([{ id: "agent-1", executor: "LOCAL_CLI" }] as never);
    db.action.findUnique.mockResolvedValue({ status: "ACTIVE", kanbanStatus: null } as never);
    db.agentRun.findMany.mockResolvedValue([]);
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "queued", runIds: ["run-2"] });
    expect(commentMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the mention that lost the race to make the Room Action as a follow-up", async () => {
    lastRun("SUCCEEDED");
    const winner = { id: "action-1", _count: { agentRuns: 1 }, workspace: { slug: "acme" }, project: null };
    db.action.findFirst.mockReset();
    db.action.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(winner as never);
    createActionMock.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "x" }),
    );
    expect(await acceptRoomMention(db, SECOND)).toMatchObject({ status: "queued", actionId: "action-1" });
    expect(commentMock).toHaveBeenCalledTimes(1);
  });
});

describe("the mention comment", () => {
  it.each(["$second", "$old/style+id:syntro.fi"])("names its event, %s", (eventId) => {
    expect(mentionEventIdOf(formatMentionComment({ ...SECOND, eventId, newMessages: [] }))).toBe(eventId);
  });
  it("is not any other comment", () => {
    expect(mentionEventIdOf("Looks good. https://matrix.to/#/!a/$second")).toBeNull();
  });
  it("notifies nobody through text from the room", () => {
    const content = formatMentionComment({
      ...SECOND,
      body: "@zoe ask @[Bo](user-1)",
      newMessages: [message("$x", "@[Cy](user-2) look")],
    });
    expect(content).not.toContain("@[");
  });
});
