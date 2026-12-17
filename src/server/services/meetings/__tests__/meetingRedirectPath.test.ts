/**
 * Unit tests for `resolveMeetingRedirectPath`, the lookup behind
 * `/session/[id]` and `/redirect-recording-to-workspace/[id]`.
 *
 * Regression (ADR-0092 known gap): both pages resolved a meeting id to its
 * workspace and project slug with no auth check, so anyone with an id learned
 * where a restricted meeting was filed.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import { buildTranscriptionAccessWhere } from "~/server/services/access";
import { resolveMeetingRedirectPath } from "../meetingRedirectPath";

const VIEWER = "user-1";
const dbMock: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

function stubMeeting(meeting: unknown) {
  dbMock.transcriptionSession.findFirst.mockResolvedValue(meeting as never);
}

describe("resolveMeetingRedirectPath", () => {
  beforeEach(() => {
    mockReset(dbMock);
  });

  it("returns null for a signed-out viewer without reading the meeting", async () => {
    expect(await resolveMeetingRedirectPath(dbMock, null, "m-1")).toBeNull();
    expect(await resolveMeetingRedirectPath(dbMock, undefined, "m-1")).toBeNull();
    expect(dbMock.transcriptionSession.findFirst).not.toHaveBeenCalled();
  });

  it("looks the meeting up behind the transcription resolver's access rule", async () => {
    stubMeeting(null);

    await resolveMeetingRedirectPath(dbMock, VIEWER, "m-1");

    expect(dbMock.transcriptionSession.findFirst.mock.calls[0]?.[0]?.where).toEqual({
      AND: [{ id: "m-1" }, buildTranscriptionAccessWhere(VIEWER)],
    });
    // Nothing reads the meeting by bare id.
    expect(dbMock.transcriptionSession.findUnique).not.toHaveBeenCalled();
  });

  it("returns null when the meeting is missing or the viewer cannot see it", async () => {
    stubMeeting(null);
    expect(await resolveMeetingRedirectPath(dbMock, VIEWER, "m-1")).toBeNull();
  });

  it("sends a viewer to the meeting's project tab", async () => {
    stubMeeting({
      project: { id: "p1", slug: "roadmap", workspace: { slug: "acme" } },
      workspace: { slug: "acme" },
    });
    expect(await resolveMeetingRedirectPath(dbMock, VIEWER, "m-1")).toBe(
      "/w/acme/projects/roadmap-p1?tab=transcriptions",
    );
  });

  it("falls back to the workspace home, then to the recordings list", async () => {
    stubMeeting({ project: null, workspace: { slug: "acme" } });
    expect(await resolveMeetingRedirectPath(dbMock, VIEWER, "m-1")).toBe("/w/acme");

    stubMeeting({ project: null, workspace: null });
    expect(await resolveMeetingRedirectPath(dbMock, VIEWER, "m-1")).toBe("/recordings");
  });
});
