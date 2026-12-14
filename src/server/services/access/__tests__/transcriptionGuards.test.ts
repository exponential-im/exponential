/**
 * Unit tests for the two helpers that close the ADR-0092 known gaps:
 * `assertTranscriptionAccess` (writes that attach something to a Meeting by
 * id) and `hideUnviewableMeetings` (rows that point back at a Meeting).
 * Mocked Prisma, no DB.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import {
  assertTranscriptionAccess,
  buildTranscriptionAccessWhere,
  hideUnviewableMeetings,
  TRANSCRIPTION_ACCESS_SELECT,
} from "../resolvers/transcriptionResolver";

const USER = "user-1";
const dbMock: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

beforeEach(() => {
  mockReset(dbMock);
});

describe("assertTranscriptionAccess", () => {
  function stubMeeting(overrides: Record<string, unknown>) {
    dbMock.transcriptionSession.findUnique.mockResolvedValue({
      id: "m-1",
      userId: "owner-1",
      projectId: null,
      workspaceId: "ws-1",
      isInviteOnly: false,
      ...overrides,
    } as never);
  }
  function stubWorkspaceRole(role: string | null) {
    dbMock.workspaceUser.findUnique.mockResolvedValue(
      (role ? { role, workspaceId: "ws-1" } : null) as never,
    );
    dbMock.teamUser.findFirst.mockResolvedValue(null as never);
  }
  function stubGrant(role: string | null) {
    dbMock.transcriptionSessionMember.findUnique.mockResolvedValue(
      (role ? { role } : null) as never,
    );
  }

  it("throws NOT_FOUND for a meeting that does not exist", async () => {
    dbMock.transcriptionSession.findUnique.mockResolvedValue(null);
    await expect(
      assertTranscriptionAccess(dbMock, USER, "missing", "edit"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("returns the access columns to a workspace member editing an open meeting", async () => {
    stubMeeting({});
    stubWorkspaceRole("member");
    stubGrant(null);

    const session = await assertTranscriptionAccess(dbMock, USER, "m-1", "edit");

    expect(session).toMatchObject({ id: "m-1", workspaceId: "ws-1" });
    expect(dbMock.transcriptionSession.findUnique).toHaveBeenCalledWith({
      where: { id: "m-1" },
      select: TRANSCRIPTION_ACCESS_SELECT,
    });
  });

  it("refuses a workspace admin on a restricted meeting they hold no grant on", async () => {
    stubMeeting({ isInviteOnly: true });
    stubWorkspaceRole("admin");
    stubGrant(null);

    await expect(
      assertTranscriptionAccess(dbMock, USER, "m-1", "edit"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      assertTranscriptionAccess(dbMock, USER, "m-1", "view"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets a viewer grant view a restricted meeting but not edit it", async () => {
    stubMeeting({ isInviteOnly: true });
    stubWorkspaceRole("member");
    stubGrant("viewer");

    await expect(
      assertTranscriptionAccess(dbMock, USER, "m-1", "view"),
    ).resolves.toMatchObject({ id: "m-1" });
    await expect(
      assertTranscriptionAccess(dbMock, USER, "m-1", "edit"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets the owner edit their restricted meeting", async () => {
    stubMeeting({ isInviteOnly: true, userId: USER });
    stubWorkspaceRole("member");
    stubGrant(null);

    await expect(
      assertTranscriptionAccess(dbMock, USER, "m-1", "edit"),
    ).resolves.toMatchObject({ id: "m-1" });
  });
});

describe("hideUnviewableMeetings", () => {
  it("nulls the meeting the user cannot view and keeps the rest of the row", async () => {
    dbMock.transcriptionSession.findMany.mockResolvedValue([{ id: "m-open" }] as never);
    const rows = [
      { id: "a1", name: "One", transcriptionSession: { id: "m-open", title: "Standup" } },
      { id: "a2", name: "Two", transcriptionSession: { id: "m-secret", title: "Hiring call" } },
      { id: "a3", name: "Three", transcriptionSession: { id: "m-secret", title: "Hiring call" } },
      { id: "a4", name: "Four", transcriptionSession: null },
    ];

    const result = await hideUnviewableMeetings(dbMock, USER, rows);

    expect(result).toEqual([
      rows[0],
      { id: "a2", name: "Two", transcriptionSession: null },
      { id: "a3", name: "Three", transcriptionSession: null },
      rows[3],
    ]);
    // One query for the whole list, through the resolver's WHERE.
    expect(dbMock.transcriptionSession.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.transcriptionSession.findMany.mock.calls[0]?.[0]).toEqual({
      where: {
        AND: [
          { id: { in: ["m-open", "m-secret"] } },
          buildTranscriptionAccessWhere(USER),
        ],
      },
      select: { id: true },
    });
  });

  it("skips the query when no row has a meeting", async () => {
    const rows = [{ id: "a1", transcriptionSession: null }, { id: "a2" }];
    expect(await hideUnviewableMeetings(dbMock, USER, rows)).toBe(rows);
    expect(dbMock.transcriptionSession.findMany).not.toHaveBeenCalled();
  });
});
