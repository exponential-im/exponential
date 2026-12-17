/**
 * Assistant links (ADR-0094): one room per link, one active room per scope,
 * no silent move of a room between scopes, and turning a link off keeps the
 * row. The gateway's list holds active links only. Mocked Prisma.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import {
  disableAssistantLink,
  getAssistantLink,
  listAssistantRooms,
  setAssistantLink,
} from "../assistantLink";
import { assistantLinkPrivacyText } from "~/app/_components/matrix/MatrixAssistantLink";

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const WHERE = { provider: "matrix", direction: "inbound", kind: "assistant" };
const INPUT = { workspaceId: "ws-1", projectId: "proj-1", roomId: "!team:syntro.fi", roomName: "Team", userId: "ada" };

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
  db.channelLink.create.mockResolvedValue({ id: "link-1", externalId: INPUT.roomId } as never);
  db.channelLink.update.mockResolvedValue({ id: "link-1", externalId: INPUT.roomId } as never);
  db.channelLink.updateMany.mockResolvedValue({ count: 0 } as never);
});

describe("setAssistantLink", () => {
  it("creates an inbound assistant row for a new room, and turns off the scope's other room", async () => {
    db.channelLink.findFirst.mockResolvedValue(null);

    expect(await setAssistantLink(db, INPUT)).toEqual({ id: "link-1", roomId: INPUT.roomId });
    expect(db.channelLink.updateMany).toHaveBeenCalledWith({
      where: { ...WHERE, workspaceId: "ws-1", projectId: "proj-1", isActive: true, externalId: { not: INPUT.roomId } },
      data: { isActive: false },
    });
    expect(db.channelLink.create).toHaveBeenCalledWith({
      data: {
        workspaceId: "ws-1", projectId: "proj-1", displayName: "Team", isActive: true,
        ...WHERE, externalId: INPUT.roomId, createdById: "ada",
      },
    });
  });

  it("turns a link that was off back on, in its own scope or a new one", async () => {
    db.channelLink.findFirst.mockResolvedValue({ id: "link-1", isActive: false, workspaceId: "ws-2", projectId: null } as never);
    await setAssistantLink(db, INPUT);
    expect(db.channelLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { workspaceId: "ws-1", projectId: "proj-1", displayName: "Team", isActive: true },
    });
  });

  it("refuses a room that already saves its threads in another scope", async () => {
    db.channelLink.findFirst.mockResolvedValue({ id: "link-1", isActive: true, workspaceId: "ws-1", projectId: "proj-2" } as never);
    await expect(setAssistantLink(db, INPUT)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.channelLink.update).not.toHaveBeenCalled();
  });
});

describe("the rest of the link's life", () => {
  it("reads the scope's active link", async () => {
    db.channelLink.findFirst.mockResolvedValue({ id: "link-1", externalId: INPUT.roomId, displayName: null } as never);
    expect(await getAssistantLink(db, { workspaceId: "ws-1", projectId: null })).toEqual({
      id: "link-1", roomId: INPUT.roomId, name: INPUT.roomId,
    });
    expect(db.channelLink.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { ...WHERE, workspaceId: "ws-1", projectId: null, isActive: true },
    }));
  });

  it("turning off keeps the row (and the Room Actions made through it)", async () => {
    db.channelLink.updateMany.mockResolvedValue({ count: 1 } as never);
    expect(await disableAssistantLink(db, { workspaceId: "ws-1", projectId: "proj-1" })).toBe(1);
    expect(db.channelLink.deleteMany).not.toHaveBeenCalled();
    expect(db.action.deleteMany).not.toHaveBeenCalled();
  });

  it("the gateway's list holds the active links only", async () => {
    db.channelLink.findMany.mockResolvedValue([{ externalId: INPUT.roomId, workspaceId: "ws-1", projectId: null }] as never);
    expect(await listAssistantRooms(db)).toEqual([{ roomId: INPUT.roomId, workspaceId: "ws-1", projectId: null }]);
    expect(db.channelLink.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ...WHERE, isActive: true } }));
  });
});

describe("the privacy text", () => {
  it("names where the threads are saved and who reads them", () => {
    expect(assistantLinkPrivacyText("Room pilot")).toBe(
      "When someone mentions Zoe in this room, that thread is saved in Room pilot, where its members can read it.",
    );
    expect(assistantLinkPrivacyText(null)).toContain("saved in this workspace");
  });
});
