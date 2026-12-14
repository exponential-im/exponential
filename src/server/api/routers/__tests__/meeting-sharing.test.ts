/**
 * Who may share a Meeting and how far (ADR-0092): the same rules as a Page,
 * through the same grant service. Anyone who can edit adds people; a
 * non-owner changes or removes only the grants they added and may not make a
 * workspace Viewer an editor; only the owner restricts. Also the Add Meeting
 * path: `createManualTranscription` takes the visibility with the meeting.
 *
 * Mocked Prisma backed by one project-less meeting and an in-memory grant
 * table, mirroring page-sharing.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

vi.hoisted(() => {
  process.env.OPENAI_API_KEY ??= "sk-test-dummy";
  process.env.AUTH_SECRET ??= "test-secret-for-unit-tests";
  process.env.SKIP_ENV_VALIDATION ??= "true";
  process.env.NODE_ENV ??= "test";
  process.env.GOOGLE_CLIENT_ID ??= "test";
  process.env.GOOGLE_CLIENT_SECRET ??= "test";
  process.env.MASTRA_API_URL ??= "http://localhost:4111";
  process.env.AUTH_DISCORD_ID ??= "test";
  process.env.AUTH_DISCORD_SECRET ??= "test";
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.DATABASE_ENCRYPTION_KEY ??= "0".repeat(64);
});

vi.mock("openai", () => ({
  default: class MockOpenAI {
    constructor(_opts?: unknown) {
      // intentionally empty
    }
  },
}));
vi.mock("next-auth", () => ({
  default: () => ({ auth: () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }),
}));
vi.mock("next-auth/providers/discord", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/notion", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/postmark", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/microsoft-entra-id", () => ({ default: vi.fn() }));
vi.mock("~/server/auth", () => ({
  auth: () => null,
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock("~/server/utils/reportHandledErrorServer", () => ({
  reportHandledErrorServer: vi.fn(),
}));
vi.mock("~/server/services/notifications/emit/emitNotification", () => ({
  emitNotification: vi.fn(() => Promise.resolve()),
}));
vi.mock("~/server/services/notifications/emit/emitAfterResponse", () => ({
  // Run the emit at once so the test can assert on it.
  emitAfterResponse: (_area: string, emit: () => Promise<unknown>) => void emit(),
  reportEmitFailure: vi.fn(),
}));
vi.mock("~/server/services/notifications/emit/mentionAdapters", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitPageCommentMention: vi.fn(() => Promise.resolve()),
}));

const dbHolder: { current: DeepMockProxy<PrismaClient> | null } = { current: null };
function getDbMock(): DeepMockProxy<PrismaClient> {
  if (!dbHolder.current) dbHolder.current = mockDeep<PrismaClient>();
  return dbHolder.current;
}
vi.mock("~/server/db", () => {
  const proxy = new Proxy(
    {},
    {
      get(_t, prop) {
        const m = getDbMock() as unknown as Record<string | symbol, unknown>;
        return m[prop as string];
      },
    },
  );
  return { db: proxy };
});

import { createMockCaller } from "~/test/trpc-helpers";

import { emitNotification } from "~/server/services/notifications/emit/emitNotification";

const MEETING_ID = "meeting-1";
const WORKSPACE_ID = "ws-1";
const OWNER = "user-owner";
const EDITOR = "user-editor";
const OTHER = "user-other";
const WS_VIEWER = "user-ws-viewer";
const OUTSIDER = "user-outsider";

const ROLES: Record<string, string> = {
  [OWNER]: "member",
  [EDITOR]: "member",
  [OTHER]: "member",
  [WS_VIEWER]: "viewer",
};

interface Grant {
  userId: string;
  role: string;
  invitedById: string | null;
}

interface Where {
  transcriptionSessionId_userId?: { userId: string };
  userId?: string | { in: string[] };
  userId_workspaceId?: { userId: string };
  role?: string;
}

interface Meeting {
  isInviteOnly: boolean;
  workspaceId: string | null;
  occurrenceId: string | null;
}

const inSet = (userId: string, where: Where) =>
  where.userId === undefined ||
  (typeof where.userId === "string" ? where.userId === userId : where.userId.in.includes(userId));

function install(db: DeepMockProxy<PrismaClient>, meeting: Meeting, grants: Grant[]) {
  db.transcriptionSession.findUnique.mockImplementation((() =>
    Promise.resolve({
      id: MEETING_ID,
      userId: OWNER,
      projectId: null,
      workspaceId: meeting.workspaceId,
      isInviteOnly: meeting.isInviteOnly,
      occurrenceId: meeting.occurrenceId,
      workspace: meeting.workspaceId ? { name: "CLEAR" } : null,
      project: null,
    })) as never);
  db.transcriptionSession.update.mockImplementation((({ data }: { data: { isInviteOnly: boolean } }) => {
    meeting.isInviteOnly = data.isInviteOnly;
    return Promise.resolve({ id: MEETING_ID, isInviteOnly: data.isInviteOnly });
  }) as never);
  db.transcriptionSessionParticipant.findFirst.mockResolvedValue(null);
  db.transcriptionSessionParticipant.findMany.mockResolvedValue([]);
  db.workspaceUser.findUnique.mockImplementation((({ where }: { where: Where }) => {
    const userId = where.userId_workspaceId?.userId ?? "";
    const role = ROLES[userId];
    return Promise.resolve(role ? { role, workspaceId: WORKSPACE_ID } : null);
  }) as never);
  db.workspaceUser.findMany.mockImplementation((({ where }: { where: Where }) =>
    Promise.resolve(
      Object.entries(ROLES)
        .filter(([userId]) => inSet(userId, where))
        .map(([userId, role]) => ({ userId, role })),
    )) as never);
  db.workspaceUser.findFirst.mockImplementation((({ where }: { where: Where }) => {
    const hit = Object.entries(ROLES).find(
      ([userId, role]) => inSet(userId, where) && (where.role === undefined || where.role === role),
    );
    return Promise.resolve(hit ? { userId: hit[0] } : null);
  }) as never);
  db.teamUser.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
  db.decision.findMany.mockResolvedValue([]);
  db.workspaceActivityEvent.deleteMany.mockResolvedValue({ count: 0 });
  db.transcriptionSessionMember.findUnique.mockImplementation((({ where }: { where: Where }) =>
    Promise.resolve(
      grants.find((g) => g.userId === where.transcriptionSessionId_userId?.userId) ?? null,
    )) as never);
  db.transcriptionSessionMember.findMany.mockImplementation((({ where }: { where: Where }) =>
    Promise.resolve(
      grants
        .filter((g) => inSet(g.userId, where))
        .map((g) => ({ ...g, user: { id: g.userId, name: g.userId, image: null, email: null } })),
    )) as never);
  db.transcriptionSessionMember.createMany.mockImplementation((({ data }: { data: Grant[] }) => {
    grants.push(...data.map((d) => ({ userId: d.userId, role: d.role, invitedById: d.invitedById })));
    return Promise.resolve({ count: data.length });
  }) as never);
  db.transcriptionSessionMember.updateMany.mockImplementation((({
    where,
    data,
  }: {
    where: Where;
    data: { role: string };
  }) => {
    const hit = grants.filter((g) => inSet(g.userId, where));
    hit.forEach((g) => (g.role = data.role));
    return Promise.resolve({ count: hit.length });
  }) as never);
  db.transcriptionSessionMember.deleteMany.mockImplementation((({ where }: { where: Where }) => {
    const before = grants.length;
    for (let i = grants.length - 1; i >= 0; i--) {
      if (inSet(grants[i]!.userId, where)) grants.splice(i, 1);
    }
    return Promise.resolve({ count: before - grants.length });
  }) as never);
  db.$transaction.mockImplementation(((ops: Promise<unknown>[]) => Promise.all(ops)) as never);
}

async function errorOf(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(TRPCError);
  return error as TRPCError;
}

describe("meeting sharing rules (ADR-0092)", () => {
  const db = getDbMock();
  let grants: Grant[];
  let meeting: Meeting;

  beforeEach(() => {
    mockReset(db);
    vi.mocked(emitNotification).mockClear();
    grants = [{ userId: WS_VIEWER, role: "viewer", invitedById: OWNER }];
    meeting = { isInviteOnly: false, workspaceId: WORKSPACE_ID, occurrenceId: null };
    install(db, meeting, grants);
  });

  it("a member who can edit shares a workspace meeting and the person is notified", async () => {
    const caller = createMockCaller({ userId: EDITOR, db });
    await expect(
      caller.transcription.invite({ id: MEETING_ID, userIds: [OTHER], role: "viewer" }),
    ).resolves.toEqual({ added: 1, updated: 0, unchanged: 0 });
    expect(grants).toContainEqual({ userId: OTHER, role: "viewer", invitedById: EDITOR });
    expect(emitNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "meeting_shared",
        subject: { sessionId: MEETING_ID, invitedUserIds: [OTHER] },
      }),
    );
  });

  it("someone who can only view cannot share", async () => {
    const caller = createMockCaller({ userId: WS_VIEWER, db });
    const error = await errorOf(
      caller.transcription.invite({ id: MEETING_ID, userIds: [OTHER], role: "viewer" }),
    );
    expect(error.code).toBe("FORBIDDEN");
    expect(error.message).toBe("You need edit access to share this meeting");
  });

  it("only workspace members can be added", async () => {
    const caller = createMockCaller({ userId: OWNER, db });
    const error = await errorOf(
      caller.transcription.invite({ id: MEETING_ID, userIds: [OUTSIDER], role: "viewer" }),
    );
    expect(error.code).toBe("BAD_REQUEST");
    expect(grants.find((g) => g.userId === OUTSIDER)).toBeUndefined();
  });

  it("an editor cannot change or remove a grant someone else added", async () => {
    const caller = createMockCaller({ userId: EDITOR, db });
    expect(
      (
        await errorOf(
          caller.transcription.updateInvite({ id: MEETING_ID, userId: WS_VIEWER, role: "viewer" }),
        )
      ).code,
    ).toBe("FORBIDDEN");
    expect(
      (await errorOf(caller.transcription.removeInvite({ id: MEETING_ID, userId: WS_VIEWER }))).code,
    ).toBe("FORBIDDEN");
    expect(grants).toEqual([{ userId: WS_VIEWER, role: "viewer", invitedById: OWNER }]);
  });

  it("only the owner makes a workspace Viewer an editor", async () => {
    const refused = await errorOf(
      createMockCaller({ userId: EDITOR, db }).transcription.invite({
        id: MEETING_ID,
        userIds: [WS_VIEWER],
        role: "editor",
      }),
    );
    expect(refused.code).toBe("FORBIDDEN");
    await createMockCaller({ userId: OWNER, db }).transcription.updateInvite({
      id: MEETING_ID,
      userId: WS_VIEWER,
      role: "editor",
    });
    expect(grants.find((g) => g.userId === WS_VIEWER)?.role).toBe("editor");
  });

  it("only the owner restricts a meeting", async () => {
    const error = await errorOf(
      createMockCaller({ userId: EDITOR, db }).transcription.setInviteOnly({
        id: MEETING_ID,
        inviteOnly: true,
      }),
    );
    expect(error.code).toBe("FORBIDDEN");
    expect(meeting.isInviteOnly).toBe(false);

    await createMockCaller({ userId: OWNER, db }).transcription.setInviteOnly({
      id: MEETING_ID,
      inviteOnly: true,
    });
    expect(meeting.isInviteOnly).toBe(true);
    // Its past feed events go: the feed is read by the whole workspace.
    expect(db.workspaceActivityEvent.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [{ entityType: "meeting", entityId: MEETING_ID }],
      },
    });
  });

  it("a restricted meeting shuts out the workspace but not the people it is shared with", async () => {
    meeting.isInviteOnly = true;
    // A workspace member with no grant: not even the Share list.
    expect(
      (await errorOf(createMockCaller({ userId: EDITOR, db }).transcription.sharing({ id: MEETING_ID })))
        .code,
    ).toBe("FORBIDDEN");
    // A grant holder who belongs to the workspace is still told so: feature
    // links and workspace chat depend on membership, not on placement.
    db.transcriptionSession.findUnique.mockImplementation((() =>
      Promise.resolve({
        id: MEETING_ID,
        userId: OWNER,
        projectId: null,
        workspaceId: WORKSPACE_ID,
        isInviteOnly: true,
        occurrenceId: null,
        transcription: "hello",
        sentencesJson: null,
        analyticsJson: null,
        notes: null,
        featureLinks: [{ id: "link-1" }],
      })) as never);
    expect(
      await createMockCaller({ userId: WS_VIEWER, db }).transcription.getDetail({ id: MEETING_ID }),
    ).toMatchObject({ isWorkspaceMember: true, featureLinks: [{ id: "link-1" }] });
    install(db, meeting, grants);
    // A grant holder sees it, and may not manage it.
    const sharing = await createMockCaller({ userId: WS_VIEWER, db }).transcription.sharing({
      id: MEETING_ID,
    });
    expect(sharing).toMatchObject({
      isInviteOnly: true,
      shareable: true,
      canShare: false,
      canManage: false,
      audience: { isInviteOnly: true, total: 2 },
    });
    expect(sharing.invitees.map((p) => p.id)).toEqual([WS_VIEWER]);
  });

  it("a ceremony's recording cannot be restricted", async () => {
    meeting.occurrenceId = "occ-1";
    const caller = createMockCaller({ userId: OWNER, db });
    const error = await errorOf(
      caller.transcription.setInviteOnly({ id: MEETING_ID, inviteOnly: true }),
    );
    expect(error.code).toBe("BAD_REQUEST");
    expect(meeting.isInviteOnly).toBe(false);
    expect((await caller.transcription.sharing({ id: MEETING_ID })).inviteOnlyBlockedReason).toContain(
      "ceremony",
    );
  });

  it("a personal meeting is the owner's only and cannot be shared", async () => {
    meeting.workspaceId = null;
    const caller = createMockCaller({ userId: OWNER, db });
    expect(await caller.transcription.sharing({ id: MEETING_ID })).toMatchObject({
      shareable: false,
      canShare: false,
      canManage: false,
      audience: { workspaceName: null, total: 1 },
    });
    expect(
      (await errorOf(caller.transcription.invite({ id: MEETING_ID, userIds: [OTHER], role: "viewer" })))
        .code,
    ).toBe("BAD_REQUEST");
  });
});

describe("createManualTranscription visibility (ADR-0092)", () => {
  const db = getDbMock();

  beforeEach(() => {
    mockReset(db);
    vi.mocked(emitNotification).mockClear();
    install(db, { isInviteOnly: false, workspaceId: WORKSPACE_ID, occurrenceId: null }, []);
    db.$transaction.mockImplementation(((fn: (tx: unknown) => Promise<unknown>) => fn(db)) as never);
    db.transcriptionSession.create.mockImplementation((({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({
        id: "new-meeting",
        title: data.title,
        workspaceId: data.workspaceId,
        projectId: null,
        userId: OWNER,
        isInviteOnly: data.isInviteOnly,
        meetingDate: null,
      })) as never);
  });

  const input = { title: "1:1", transcription: "hello", workspaceId: WORKSPACE_ID };

  it("creates a meeting only its creator can see", async () => {
    await createMockCaller({ userId: OWNER, db }).transcription.createManualTranscription({
      ...input,
      isInviteOnly: true,
    });
    const data = db.transcriptionSession.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data.isInviteOnly).toBe(true);
    expect(data.members).toBeUndefined();
    expect(emitNotification).not.toHaveBeenCalled();
  });

  it("creates a restricted meeting shared with one named member, who is notified", async () => {
    await createMockCaller({ userId: OWNER, db }).transcription.createManualTranscription({
      ...input,
      isInviteOnly: true,
      // The creator always has access, so a grant to themselves is dropped.
      grants: [
        { userId: OTHER, role: "editor" },
        { userId: OWNER, role: "viewer" },
      ],
    });
    const data = db.transcriptionSession.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(data.isInviteOnly).toBe(true);
    expect(data.members).toEqual({
      create: [{ userId: OTHER, role: "editor", invitedById: OWNER }],
    });
    expect(emitNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "meeting_shared",
        subject: { sessionId: "new-meeting", invitedUserIds: [OTHER] },
      }),
    );
  });

  it("refuses to share with someone outside the workspace", async () => {
    const error = await errorOf(
      createMockCaller({ userId: OWNER, db }).transcription.createManualTranscription({
        ...input,
        grants: [{ userId: OUTSIDER, role: "viewer" }],
      }),
    );
    expect(error.code).toBe("BAD_REQUEST");
    expect(db.transcriptionSession.create).not.toHaveBeenCalled();
  });

  it("refuses visibility settings on a personal meeting", async () => {
    const error = await errorOf(
      createMockCaller({ userId: OWNER, db }).transcription.createManualTranscription({
        title: "1:1",
        transcription: "hello",
        isInviteOnly: true,
      }),
    );
    expect(error.code).toBe("BAD_REQUEST");
    expect(db.transcriptionSession.create).not.toHaveBeenCalled();
  });
});
