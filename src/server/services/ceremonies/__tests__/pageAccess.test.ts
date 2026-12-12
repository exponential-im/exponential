import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { mockDeep } from "vitest-mock-extended";
import {
  applyCeremonyPageAccess,
  changesPrivateAudience,
  listCeremonyPageIds,
  privatePageCreateData,
} from "../pageAccess";

/** A deep Prisma mock whose interactive `$transaction` runs on the same mock. */
function mockDb() {
  const db = mockDeep<PrismaClient>();
  db.$transaction.mockImplementation(((fn: (tx: PrismaClient) => unknown) => fn(db)) as never);
  return db;
}

const state = {
  privateToParticipants: true,
  ownerId: "owner",
  teamId: null,
  participantUserIds: ["a", "b"],
};

describe("changesPrivateAudience", () => {
  it("is true when the setting is switched either way", () => {
    expect(changesPrivateAudience({ ...state, privateToParticipants: false }, state)).toBe(true);
    expect(changesPrivateAudience(state, { ...state, privateToParticipants: false })).toBe(true);
  });

  it("ignores people changes on a ceremony that is not private", () => {
    const open = { ...state, privateToParticipants: false };
    expect(changesPrivateAudience(open, { ...open, participantUserIds: ["c"], ownerId: "x", teamId: "t" })).toBe(false);
  });

  it("on a private ceremony, is true for an owner, team or participant change", () => {
    expect(changesPrivateAudience(state, { ...state, ownerId: "x" })).toBe(true);
    expect(changesPrivateAudience(state, { ...state, teamId: "t" })).toBe(true);
    expect(changesPrivateAudience(state, { ...state, participantUserIds: ["a"] })).toBe(true);
    expect(changesPrivateAudience(state, { ...state, participantUserIds: ["a", "c"] })).toBe(true);
  });

  it("is false when the same people come back in another order", () => {
    expect(changesPrivateAudience(state, { ...state, participantUserIds: ["b", "a", "a"] })).toBe(false);
  });
});

describe("privatePageCreateData", () => {
  it("makes the page invite-only with an editor grant for everyone but its creator", () => {
    expect(privatePageCreateData(["owner", "a"], "owner", null)).toEqual({
      isInviteOnly: true,
      members: { create: [{ userId: "a", role: "editor", invitedById: null }] },
    });
  });
});

describe("listCeremonyPageIds", () => {
  it("collects notes pages and pre-read pages, once each", async () => {
    const db = mockDb();
    db.ceremonyOccurrence.findMany.mockResolvedValue([
      { notesPageId: "notes-1", agenda: { version: 2, sections: [], preReadPageId: "pre-1" } },
      { notesPageId: null, agenda: null },
      { notesPageId: "notes-2", agenda: { version: 2, sections: [] } },
    ] as never);

    expect((await listCeremonyPageIds(db, "cer-1")).sort()).toEqual(["notes-1", "notes-2", "pre-1"]);
  });
});

describe("applyCeremonyPageAccess", () => {
  const ceremony = {
    id: "cer-1",
    ownerId: "owner",
    teamId: "team-1",
    privateToParticipants: true,
    participants: [{ userId: "a" }],
  };

  it("on a private ceremony, closes every page and grants participants, team members and the owner", async () => {
    const db = mockDb();
    db.ceremony.findUnique.mockResolvedValue(ceremony as never);
    db.ceremonyOccurrence.findMany.mockResolvedValue([
      { notesPageId: "notes-1", agenda: { version: 2, sections: [], preReadPageId: "pre-gone" } },
    ] as never);
    // The pre-read was deleted: only the notes page still exists.
    db.knowledgePage.findMany.mockResolvedValue([{ id: "notes-1", createdById: "owner" }] as never);
    db.teamUser.findMany.mockResolvedValue([{ userId: "t" }] as never);

    const res = await applyCeremonyPageAccess(db, "cer-1", { revokeUserIds: ["a", "gone"], actorUserId: "owner" });

    expect(res).toEqual({ pageCount: 1, isPrivate: true });
    expect(db.knowledgePage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["notes-1"] } },
      data: { isInviteOnly: true },
    });
    expect(db.knowledgePageMember.createMany).toHaveBeenCalledWith({
      data: [
        { pageId: "notes-1", userId: "a", role: "editor", invitedById: "owner" },
        { pageId: "notes-1", userId: "t", role: "editor", invitedById: "owner" },
      ],
      skipDuplicates: true,
    });
    // "a" is still a participant and keeps the grant; only "gone" loses it.
    expect(db.knowledgePageMember.deleteMany).toHaveBeenCalledWith({
      where: { pageId: { in: ["notes-1"] }, userId: { in: ["gone"] } },
    });
  });

  it("when the setting is off, reopens the pages and leaves grants alone", async () => {
    const db = mockDb();
    db.ceremony.findUnique.mockResolvedValue({ ...ceremony, privateToParticipants: false } as never);
    db.ceremonyOccurrence.findMany.mockResolvedValue([{ notesPageId: "notes-1", agenda: null }] as never);
    db.knowledgePage.findMany.mockResolvedValue([{ id: "notes-1", createdById: "owner" }] as never);

    const res = await applyCeremonyPageAccess(db, "cer-1", { revokeUserIds: ["a"] });

    expect(res).toEqual({ pageCount: 1, isPrivate: false });
    expect(db.knowledgePage.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["notes-1"] }, isInviteOnly: true },
      data: { isInviteOnly: false },
    });
    expect(db.knowledgePageMember.createMany).not.toHaveBeenCalled();
    expect(db.knowledgePageMember.deleteMany).not.toHaveBeenCalled();
  });

  it("does nothing for a ceremony with no pages yet", async () => {
    const db = mockDb();
    db.ceremony.findUnique.mockResolvedValue(ceremony as never);
    db.ceremonyOccurrence.findMany.mockResolvedValue([] as never);

    expect(await applyCeremonyPageAccess(db, "cer-1")).toEqual({ pageCount: 0, isPrivate: true });
    expect(db.knowledgePage.updateMany).not.toHaveBeenCalled();
  });
});
