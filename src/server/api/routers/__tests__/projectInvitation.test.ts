/**
 * `projectInvitation`: invite a guest to one project by email (ticket
 * rough.salmon). Covers who may invite, the two branches (an address with an
 * account is added straight away; any other gets a pending invitation and an
 * email to /project-invite/<token>), the "emails must match" rule on accept,
 * and that the public token lookup leaks neither the token nor the project's
 * URL to someone who is not yet a member.
 *
 * Mocked Prisma (`mockDeep<PrismaClient>()`); the access layer is stubbed to a
 * single "can this caller manage members" switch. No real DB, ever (see
 * CLAUDE.md "Test database safety").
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

/** Whether the caller may manage the project's members, for every check. */
const accessState = { canManage: true };
vi.mock("~/server/services/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/server/services/access")>();
  return {
    ...actual,
    requireProjectAccess:
      () =>
      ({ next }: { next: () => Promise<unknown> }) => {
        if (!accessState.canManage) throw new TRPCError({ code: "FORBIDDEN", message: "denied" });
        return next();
      },
    getProjectAccess: vi.fn(async () => ({})),
    canManageProjectMembers: () => accessState.canManage,
  };
});

vi.mock("~/server/services/EmailService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/server/services/EmailService")>();
  return { ...actual, sendProjectInvitationEmail: vi.fn().mockResolvedValue(undefined) };
});

import { createMockCaller } from "~/test/trpc-helpers";
import { createCaller } from "~/server/api/root";
import { sendProjectInvitationEmail } from "~/server/services/EmailService";
import { trimWorkspaceForGuest } from "~/server/api/routers/workspace";

const OWNER = { id: "user-owner", email: "owner@example.com", name: "Owner" };
const GUEST_EMAIL = "guest@example.com";
const PROJECT = {
  id: "proj-1",
  name: "Launch",
  slug: "launch",
  createdById: OWNER.id,
  workspace: { slug: "personal-owner", name: "Personal" },
};
const PROJECT_PATH = "/w/personal-owner/projects/launch-proj-1";

function ownerCaller(db: DeepMockProxy<PrismaClient>) {
  return createMockCaller({ userId: OWNER.id, email: OWNER.email, db: db as unknown as PrismaClient });
}

let db: DeepMockProxy<PrismaClient>;

beforeEach(() => {
  db = getDbMock();
  mockReset(db);
  vi.mocked(sendProjectInvitationEmail).mockClear();
  accessState.canManage = true;
  // humanOnlyProcedure resolves the caller: a person, not an agent.
  db.user.findUnique.mockResolvedValue({ isAgent: false } as never);
  db.project.findUnique.mockResolvedValue(PROJECT as never);
  db.$transaction.mockResolvedValue([] as never);
});

describe("projectInvitation.invite", () => {
  it("creates a pending, lowercased invitation and emails a /project-invite/ link", async () => {
    db.user.findFirst.mockResolvedValue(null);
    db.projectInvitation.findUnique.mockResolvedValue(null);
    db.projectInvitation.upsert.mockResolvedValue({
      id: "inv-1",
      email: GUEST_EMAIL,
      role: "editor",
      expiresAt: new Date(),
    } as never);

    const result = await ownerCaller(db).projectInvitation.invite({
      projectId: PROJECT.id,
      email: "Guest@Example.com",
      role: "editor",
    });

    expect(result.type).toBe("invitation_created");
    const upsert = db.projectInvitation.upsert.mock.calls[0]![0];
    expect(upsert.where).toEqual({ projectId_email: { projectId: PROJECT.id, email: GUEST_EMAIL } });
    expect(upsert.create).toMatchObject({ email: GUEST_EMAIL, role: "editor", createdById: OWNER.id });
    expect(db.projectMember.create).not.toHaveBeenCalled();

    expect(sendProjectInvitationEmail).toHaveBeenCalledTimes(1);
    const email = vi.mocked(sendProjectInvitationEmail).mock.calls[0]![0];
    expect(email.to).toBe(GUEST_EMAIL);
    expect(email.projectName).toBe("Launch");
    expect(email.ctaUrl).toMatch(/\/project-invite\/[0-9a-f]{64}$/);
  });

  it("adds an address that already has an account as a member straight away", async () => {
    db.user.findFirst.mockResolvedValue({ id: "user-g", name: "Guest", email: GUEST_EMAIL, isAgent: false } as never);
    db.projectMember.findUnique.mockResolvedValue(null);
    db.projectMember.create.mockResolvedValue({ id: "pm-1" } as never);

    const result = await ownerCaller(db).projectInvitation.invite({
      projectId: PROJECT.id,
      email: GUEST_EMAIL,
      role: "viewer",
    });

    expect(result.type).toBe("member_added");
    expect(db.projectMember.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ projectId: PROJECT.id, userId: "user-g", role: "viewer" }),
    });
    expect(db.projectInvitation.upsert).not.toHaveBeenCalled();
    expect(vi.mocked(sendProjectInvitationEmail).mock.calls[0]![0].ctaUrl).toMatch(/\/w\/personal-owner\/projects\/launch-proj-1$/);
  });

  it("refuses an address that is already a member", async () => {
    db.user.findFirst.mockResolvedValue({ id: "user-g", name: "Guest", email: GUEST_EMAIL, isAgent: false } as never);
    db.projectMember.findUnique.mockResolvedValue({ id: "pm-1" } as never);

    await expect(
      ownerCaller(db).projectInvitation.invite({ projectId: PROJECT.id, email: GUEST_EMAIL, role: "editor" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("refuses a second invitation while one is pending", async () => {
    db.user.findFirst.mockResolvedValue(null);
    db.projectInvitation.findUnique.mockResolvedValue({
      status: "pending",
      expiresAt: new Date(Date.now() + 60_000),
    } as never);

    await expect(
      ownerCaller(db).projectInvitation.invite({ projectId: PROJECT.id, email: GUEST_EMAIL, role: "editor" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.projectInvitation.upsert).not.toHaveBeenCalled();
  });

  it("never invites a guest as admin", async () => {
    await expect(
      ownerCaller(db).projectInvitation.invite({
        projectId: PROJECT.id,
        email: GUEST_EMAIL,
        role: "admin" as never,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("needs the project to be in a workspace", async () => {
    db.project.findUnique.mockResolvedValue({ ...PROJECT, workspace: null } as never);
    await expect(
      ownerCaller(db).projectInvitation.invite({ projectId: PROJECT.id, email: GUEST_EMAIL, role: "editor" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("is refused to someone who cannot manage the project's members", async () => {
    accessState.canManage = false;
    await expect(
      ownerCaller(db).projectInvitation.invite({ projectId: PROJECT.id, email: GUEST_EMAIL, role: "editor" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.projectInvitation.upsert).not.toHaveBeenCalled();
  });
});

describe("projectInvitation.cancel / resend", () => {
  const pending = {
    id: "inv-1",
    projectId: PROJECT.id,
    email: GUEST_EMAIL,
    role: "editor",
    status: "pending",
    project: PROJECT,
  };

  it("refuses someone who cannot manage the project's members", async () => {
    accessState.canManage = false;
    db.projectInvitation.findUnique.mockResolvedValue(pending as never);
    await expect(ownerCaller(db).projectInvitation.cancel({ invitationId: "inv-1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(db.projectInvitation.update).not.toHaveBeenCalled();
  });

  it("resend rotates the token and emails the new link", async () => {
    db.projectInvitation.findUnique.mockResolvedValue({ ...pending, token: "old" } as never);
    const result = await ownerCaller(db).projectInvitation.resend({ invitationId: "inv-1" });
    const update = db.projectInvitation.update.mock.calls[0]![0];
    expect(update.data.token).not.toBe("old");
    expect(result.inviteUrl).toContain(`/project-invite/${update.data.token as string}`);
    expect(sendProjectInvitationEmail).toHaveBeenCalledTimes(1);
  });
});

describe("projectInvitation.getByToken", () => {
  const row = {
    id: "inv-1",
    email: GUEST_EMAIL,
    role: "editor",
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000),
    projectId: PROJECT.id,
    project: PROJECT,
    createdBy: { name: "Owner", image: null },
  };

  it("hides the project's URL from someone who is not a member yet", async () => {
    db.projectInvitation.findUnique.mockResolvedValue(row as never);
    const caller = createCaller({
      db: db as unknown as PrismaClient,
      session: null,
      headers: new Headers(),
    });
    const result = await caller.projectInvitation.getByToken({ token: "tok" });
    expect(result).toMatchObject({ projectName: "Launch", isLoggedIn: false, isMember: false, projectPath: null });
    expect(result).not.toHaveProperty("token");
  });

  it("gives a member the project's URL", async () => {
    db.projectInvitation.findUnique.mockResolvedValue({ ...row, status: "accepted" } as never);
    db.projectMember.findUnique.mockResolvedValue({ id: "pm-1" } as never);
    const caller = createMockCaller({ userId: "user-g", email: GUEST_EMAIL, db: db as unknown as PrismaClient });
    const result = await caller.projectInvitation.getByToken({ token: "tok" });
    expect(result).toMatchObject({ isMember: true, isForCurrentUser: true, projectPath: PROJECT_PATH });
  });

  it("treats a cancelled invitation as invalid", async () => {
    db.projectInvitation.findUnique.mockResolvedValue({ ...row, status: "cancelled" } as never);
    const caller = createMockCaller({ userId: "user-g", email: GUEST_EMAIL, db: db as unknown as PrismaClient });
    await expect(caller.projectInvitation.getByToken({ token: "tok" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("projectInvitation.accept", () => {
  const row = {
    id: "inv-1",
    projectId: PROJECT.id,
    email: GUEST_EMAIL,
    role: "editor",
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000),
    project: PROJECT,
  };

  it("refuses an account whose email is not the invited one", async () => {
    db.projectInvitation.findUnique.mockResolvedValue(row as never);
    const caller = createMockCaller({ userId: "user-x", email: "someone@else.com", db: db as unknown as PrismaClient });
    await expect(caller.projectInvitation.accept({ token: "tok" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("accepts for the invited address, ignoring case, and returns the project's path", async () => {
    db.projectInvitation.findUnique.mockResolvedValue(row as never);
    const caller = createMockCaller({ userId: "user-g", email: "GUEST@example.com", db: db as unknown as PrismaClient });
    const result = await caller.projectInvitation.accept({ token: "tok" });
    expect(result.projectPath).toBe(PROJECT_PATH);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.projectMember.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ projectId: PROJECT.id, userId: "user-g", role: "editor" }),
        update: {},
      }),
    );
  });

  it("refuses an expired invitation", async () => {
    db.projectInvitation.findUnique.mockResolvedValue({ ...row, expiresAt: new Date(Date.now() - 1000) } as never);
    const caller = createMockCaller({ userId: "user-g", email: GUEST_EMAIL, db: db as unknown as PrismaClient });
    await expect(caller.projectInvitation.accept({ token: "tok" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("projectInvitation.decline", () => {
  const row = { id: "inv-1", email: GUEST_EMAIL, status: "pending" };

  it("marks the invitation declined, so a later sign-in does not auto-accept it", async () => {
    db.projectInvitation.findUnique.mockResolvedValue(row as never);
    const caller = createMockCaller({ userId: "user-g", email: GUEST_EMAIL, db: db as unknown as PrismaClient });
    await caller.projectInvitation.decline({ token: "tok" });
    expect(db.projectInvitation.updateMany).toHaveBeenCalledWith({
      where: { id: "inv-1", status: "pending" },
      data: { status: "declined" },
    });
  });

  it("refuses an account whose email is not the invited one", async () => {
    db.projectInvitation.findUnique.mockResolvedValue(row as never);
    const caller = createMockCaller({ userId: "user-x", email: "someone@else.com", db: db as unknown as PrismaClient });
    await expect(caller.projectInvitation.decline({ token: "tok" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.projectInvitation.updateMany).not.toHaveBeenCalled();
  });

  it("a declined invitation can no longer be accepted", async () => {
    db.projectInvitation.findUnique.mockResolvedValue({
      ...row,
      projectId: PROJECT.id,
      role: "editor",
      status: "declined",
      expiresAt: new Date(Date.now() + 60_000),
      project: PROJECT,
    } as never);
    const caller = createMockCaller({ userId: "user-g", email: GUEST_EMAIL, db: db as unknown as PrismaClient });
    await expect(caller.projectInvitation.accept({ token: "tok" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe("trimWorkspaceForGuest", () => {
  it("drops the member roster and the owner's email", () => {
    const trimmed = trimWorkspaceForGuest({
      id: "ws",
      members: [{ user: { email: "member@example.com" } }],
      owner: { id: OWNER.id, name: "Owner", email: OWNER.email, image: null },
    });
    expect(trimmed.members).toEqual([]);
    expect(trimmed.owner).toEqual({ id: OWNER.id, name: "Owner", email: null, image: null });
    expect(trimmed.id).toBe("ws");
  });

  it("leaves a workspace without an owner field alone apart from members", () => {
    const trimmed = trimWorkspaceForGuest({ id: "ws", members: [{ userId: "u" }] });
    expect(trimmed).toEqual({ id: "ws", members: [] });
  });
});
