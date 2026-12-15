/**
 * An Assistant never deletes a record, through any route (ADR-0091 §3,
 * ADR-0071 "Enforcement tests shall cover bypass routes"). Closing an Action
 * is covered in `services/actions/__tests__/applyActionUpdate.test.ts`.
 *
 * The first block reads the whole app router, so a delete added tomorrow fails
 * here until someone decides whether an Assistant may call it. Mocked Prisma.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

vi.hoisted(() => {
  process.env.OPENAI_API_KEY ??= "sk-test-dummy";
  process.env.AUTH_SECRET ??= "test-secret-for-unit-tests";
  process.env.SKIP_ENV_VALIDATION ??= "true";
  process.env.GOOGLE_CLIENT_ID ??= "test";
  process.env.GOOGLE_CLIENT_SECRET ??= "test";
  process.env.MASTRA_API_URL ??= "http://localhost:4111";
  process.env.AUTH_DISCORD_ID ??= "test";
  process.env.AUTH_DISCORD_SECRET ??= "test";
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.DATABASE_ENCRYPTION_KEY ??= "0".repeat(64);
});

vi.mock("next-auth", () => ({
  default: () => ({ auth: () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }),
}));
vi.mock("~/server/auth", () => ({ auth: () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("~/server/db", () => ({ db: {} }));

import { appRouter, createCaller } from "~/server/api/root";
import { humanOnlyProcedure } from "~/server/api/trpc";
import { ASSISTANT_REFUSED_PROCEDURES } from "~/server/services/access/assistantLimits";

interface ProcedureLike {
  _def: { type: string; middlewares: unknown[] };
}

const procedures = (appRouter as unknown as { _def: { procedures: Record<string, ProcedureLike> } })._def.procedures;

/** A mutation whose own name says it takes something away. */
const DELETE_NAME = /delete|remove|destroy|purge|discard|clear|merge|revoke|disconnect/i;

/**
 * Mutations with such a name that an Assistant may call, and why. They take
 * away a link, a seat or a cached copy; the records on both sides stay.
 */
const ALLOWED: Record<string, string> = {
  "calendar.clearCache": "drops a cached copy, not a record",
  "collection.removeMember": "takes a contact off a list; the contact stays",
  "dailyPlan.removeTask": "takes a task off a day plan; the action stays",
  "integrationPermission.revokePermission": "withdraws a share; the connection stays",
  "list.removeAction": "takes an action off a list; the action stays",
  "mastra.removeTicketDependency": "removes a link between two tickets",
  "page.removeInvite": "withdraws a share; the page stays",
  "product.ticket.removeDependency": "removes a link between two tickets",
  "project.removeMember": "withdraws access; the project and its work stay",
  "tag.removeFromAction": "takes a tag off an action; both stay",
  "team.removeMember": "withdraws access; the team stays",
  "transcription.removeInvite": "withdraws a share; the meeting stays",
  "transcription.removeParticipant": "takes a name off a meeting; the meeting stays",
};

/** The gate `humanOnlyProcedure` adds last: such a procedure already refuses every agent. */
const humanOnlyGate = (humanOnlyProcedure as unknown as ProcedureLike)._def.middlewares.at(-1);
const isHumanOnly = (path: string) => procedures[path]!._def.middlewares.includes(humanOnlyGate);

describe("every delete in the app router is classified", () => {
  const deletes = Object.entries(procedures)
    .filter(([path, procedure]) => procedure._def.type === "mutation" && DELETE_NAME.test(path.split(".").at(-1)!))
    .map(([path]) => path);

  it("finds the deletes", () => {
    expect(deletes.length).toBeGreaterThan(80);
    expect(deletes).toContain("product.ticket.delete");
  });

  it("each one is refused to an Assistant, human-only, or allowed for a stated reason", () => {
    const unclassified = deletes.filter(
      (path) => !ASSISTANT_REFUSED_PROCEDURES.has(path) && !isHumanOnly(path) && !(path in ALLOWED),
    );
    expect(unclassified).toEqual([]);
  });

  it("the list names only procedures that exist, and none is also allowed", () => {
    expect([...ASSISTANT_REFUSED_PROCEDURES].filter((path) => !(path in procedures))).toEqual([]);
    expect(Object.keys(ALLOWED).filter((path) => !(path in procedures))).toEqual([]);
    expect(Object.keys(ALLOWED).filter((path) => ASSISTANT_REFUSED_PROCEDURES.has(path))).toEqual([]);
  });
});

/**
 * Code that closes or deletes Actions without `applyActionUpdate`: the sync
 * writers, the old chat tools and a direct Prisma delete. A procedure that
 * reaches one has nothing in its name to say so, so this reads the source.
 */
const DIRECT_ACTION_WRITERS =
  /\b(runNotionPullSync|runNewSyncEngine|createActionTools)\(|\b(notionSyncService|mondaySyncService)\.|\.action\.(delete|deleteMany)\(/;

describe("every route to a direct Action writer is refused", () => {
  const SRC = path.resolve(process.cwd(), "src");
  const PROCEDURE_START = /\n[ \t]+([a-zA-Z]+): *(?:\w*[pP]rocedure\w*|apiKeyMiddleware)\b/g;
  /** Router files mounted under another name in `root.ts`. */
  const MOUNTED_AS: Record<string, string> = { tool: "tools" };

  // Every file that defines a router, plugins and subfolders included. A route
  // is named `<file>.<procedure>`, so one on a nested router gets a name that is
  // not on the list: the test then fails instead of missing it.
  const routerFiles = readdirSync(SRC, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts") && !file.includes("__tests__"))
    .map((file) => ({ file, source: readFileSync(path.join(SRC, file)).toString("utf8") }))
    .filter(({ source }) => source.includes("createTRPCRouter("));

  const routes = routerFiles.flatMap(({ file, source }) => {
    const name = path.basename(file, ".ts");
    const starts = [...source.matchAll(PROCEDURE_START)];
    return starts
      .filter((start, i) => DIRECT_ACTION_WRITERS.test(source.slice(start.index, starts[i + 1]?.index)))
      .map((start) => `${MOUNTED_AS[name] ?? name}.${start[1]}`);
  });

  it("reads the plugin routers too", () => {
    expect(routerFiles.map(({ file }) => file)).toContain(path.join("plugins", "product", "server", "routers", "ticket.ts"));
  });

  it("finds the known ones", () => {
    expect(routes).toEqual(
      expect.arrayContaining([
        "action.bulkDelete",
        "projectWorkflow.execute",
        "tools.chat",
        "workflow.run",
        "workflow.smartSync",
      ]),
    );
  });

  it("each one is on the list", () => {
    expect(routes.filter((route) => !ASSISTANT_REFUSED_PROCEDURES.has(route))).toEqual([]);
  });
});

describe("the refusal", () => {
  const ASSISTANT = "user-assistant";
  const EXTERNAL_AGENT = "user-external-agent";
  const PERSON = "user-person";
  const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

  function callerFor(userId: string, tokenType?: string, agentRunId?: string) {
    return createCaller({
      db,
      tokenType,
      agentRunId,
      session: {
        user: { id: userId, email: `${userId}@test.com`, name: "Test", image: null, isAdmin: false },
        expires: new Date(Date.now() + 60_000).toISOString(),
      },
      headers: new Headers(),
    } as never);
  }

  beforeEach(() => {
    mockReset(db);
    // Only the Assistant's shadow user matches `assistant: { isNot: null }`.
    db.externalAgent.findFirst.mockImplementation(((args: { where: { shadowUserId: string; assistant: unknown } }) =>
      Promise.resolve(
        args.where.shadowUserId === ASSISTANT && args.where.assistant ? { id: "agent-1" } : null,
      )) as never);
    db.action.findMany.mockResolvedValue([] as never);
    db.action.deleteMany.mockResolvedValue({ count: 1 } as never);
  });

  it.each([
    ["a runner key on the owner's device", "agent-key", undefined],
    ["a hosted run's token", "agent-context", "run-1"],
    ["a person's token type", "api-token", undefined],
  ])("an Assistant is refused with %s, and nothing is deleted", async (_label, tokenType, runId) => {
    await expect(
      callerFor(ASSISTANT, tokenType, runId).action.bulkDelete({ actionIds: ["a1"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("A person does it") });
    expect(db.action.deleteMany).not.toHaveBeenCalled();
  });

  it.each([...ASSISTANT_REFUSED_PROCEDURES])("%s refuses an Assistant before it reads the input", async (route) => {
    // Walk the caller by path: "product.ticket.delete" → caller.product.ticket.delete.
    const call = route
      .split(".")
      .reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], callerFor(ASSISTANT, "agent-key"));
    await expect((call as (input: unknown) => Promise<unknown>)({})).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("A person does it"),
    });
  });

  it("holds on a nested router and on an apiKeyMiddleware procedure", async () => {
    const assistant = callerFor(ASSISTANT, "agent-key");
    await expect(assistant.product.ticket.delete({ id: "t1" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(assistant.timeEntry.delete({ id: "e1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("A person does it"),
    });
    expect(db.ticket.delete).not.toHaveBeenCalled();
    expect(db.timeEntry.delete).not.toHaveBeenCalled();
    expect(db.timeEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("an Assistant cannot confirm a finished run, so the run stays in the owner's inbox", async () => {
    await expect(
      callerFor(ASSISTANT, "agent-key").inbox.reviewDelegated({ runId: "run-1", markDone: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.agentRun.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a person", PERSON, undefined],
    ["Zoe working for a person in chat", PERSON, "agent-context"],
    ["an External agent that is not an Assistant", EXTERNAL_AGENT, "agent-key"],
  ])("%s still deletes", async (_label, userId, tokenType) => {
    await callerFor(userId, tokenType).action.bulkDelete({ actionIds: ["a1"] });
    expect(db.action.deleteMany).toHaveBeenCalledOnce();
  });
});
