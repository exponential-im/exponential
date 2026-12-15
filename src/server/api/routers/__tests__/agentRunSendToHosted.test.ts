/**
 * agentRun.sendToHosted (ADR-0091), "Run it in the cloud instead": the
 * agent's owner sends one queued local run to the hosted Assistant. One
 * guarded write, then a dispatch kick; every other case is refused and
 * changes nothing. Mocked Prisma.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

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
vi.mock("openai", () => ({ default: class { constructor(_o?: unknown) { /* noop */ } } }));
vi.mock("next-auth", () => ({ default: () => ({ auth: () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }) }));
vi.mock("next-auth/providers/discord", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/notion", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/postmark", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/microsoft-entra-id", () => ({ default: vi.fn() }));
vi.mock("~/server/auth", () => ({ auth: () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }));

const afterMock = vi.fn((cb: () => unknown) => void cb());
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: (cb: () => unknown) => afterMock(cb),
}));
const dispatchMock = vi.fn().mockResolvedValue(undefined);
vi.mock("~/server/services/agentRuns/dispatch", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  triggerDispatch: (...args: unknown[]) => dispatchMock(...args),
}));

const dbHolder: { current: DeepMockProxy<PrismaClient> | null } = { current: null };
function getDbMock(): DeepMockProxy<PrismaClient> {
  if (!dbHolder.current) dbHolder.current = mockDeep<PrismaClient>();
  return dbHolder.current;
}
vi.mock("~/server/db", () => {
  const proxy = new Proxy({}, { get(_t, prop) { return (getDbMock() as unknown as Record<string | symbol, unknown>)[prop as string]; } });
  return { db: proxy };
});

import { createMockCaller } from "~/test/trpc-helpers";

const OWNER = "owner-1";
const RUN = "run-1";
const queuedLocal = { id: RUN, status: "QUEUED", executor: "LOCAL_CLI" };

describe("agentRun.sendToHosted", () => {
  let db: DeepMockProxy<PrismaClient>;
  beforeEach(() => {
    db = getDbMock();
    mockReset(db);
    afterMock.mockClear();
    dispatchMock.mockClear();
    vi.stubEnv("MASTRA_API_URL", "http://mastra.internal:4111");
    db.$transaction.mockImplementation(((cb: (tx: unknown) => unknown) => cb(db)) as never);
    db.agentRunEvent.aggregate.mockResolvedValue({ _max: { seq: 0 } } as never);
    db.agentRunEvent.create.mockResolvedValue({ id: "ev", seq: 1 } as never);
    db.agentRun.update.mockResolvedValue({} as never);
    db.agentRun.updateMany.mockResolvedValue({ count: 1 } as never);
    db.agentRun.findFirst.mockResolvedValue(queuedLocal as never);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const send = (userId = OWNER) => createMockCaller({ userId, db }).agentRun.sendToHosted({ runId: RUN });

  it("moves the owner's queued local run to the hosted Assistant and kicks the dispatcher", async () => {
    const result = await send();

    expect(result).toEqual({ sent: true });
    // Resolved through the caller's own agent, never by run id alone.
    expect(db.agentRun.findFirst.mock.calls[0]?.[0]).toMatchObject({
      where: { id: RUN, agent: { ownerId: OWNER } },
    });
    // One guarded write: only a run that is still QUEUED and LOCAL_CLI changes, and only its executor.
    expect(db.agentRun.updateMany).toHaveBeenCalledTimes(1);
    expect(db.agentRun.updateMany.mock.calls[0]?.[0]).toEqual({
      where: { id: RUN, status: "QUEUED", executor: "LOCAL_CLI" },
      data: { executor: "MASTRA" },
    });
    expect(db.agentRunEvent.create.mock.calls[0]?.[0]).toMatchObject({
      data: { runId: RUN, kind: "log", payload: { text: "Sent to the hosted Assistant", sentToHosted: true, by: OWNER } },
    });
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith(RUN);
  });

  it("refuses when this install has no hosted Assistant, before any read or write", async () => {
    vi.stubEnv("MASTRA_API_URL", "");
    vi.stubEnv("NODE_ENV", "production");

    await expect(send()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(db.agentRun.findFirst).not.toHaveBeenCalled();
    expect(db.agentRun.updateMany).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("is NOT_FOUND for a run of somebody else's agent, and for an unknown run", async () => {
    db.agentRun.findFirst.mockResolvedValue(null as never);

    await expect(send("stranger")).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(db.agentRun.findFirst.mock.calls[0]?.[0]).toMatchObject({ where: { agent: { ownerId: "stranger" } } });
    expect(db.agentRun.updateMany).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it.each(["RUNNING", "SUCCEEDED", "FAILED", "WAITING_ON_OWNER", "CANCELLED", "TIMED_OUT"])(
    "refuses a run that is %s",
    async (status) => {
      db.agentRun.findFirst.mockResolvedValue({ ...queuedLocal, status } as never);

      await expect(send()).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: `Run is ${status}` });

      expect(db.agentRun.updateMany).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
    },
  );

  it("refuses a run that is already a hosted run", async () => {
    db.agentRun.findFirst.mockResolvedValue({ ...queuedLocal, executor: "MASTRA" } as never);

    await expect(send()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(db.agentRun.updateMany).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("refuses when a runner claimed the run first: the guarded write changes nothing", async () => {
    db.agentRun.updateMany.mockResolvedValue({ count: 0 } as never);

    await expect(send()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "A runner picked up this run first",
    });

    expect(db.agentRunEvent.create).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
  });
});
