/**
 * The usage record of a run that a local runner worked (ADR-0091): one
 * own-key, zero-cost `UsageEvent` per finished `LOCAL_CLI` run, and nothing
 * for a hosted run, for a run with no workspace, or on an install that does
 * not meter. Mocked Prisma.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import { recordLocalRunUsage } from "../localUsage";

const METER = { BILLING_MODE: "meter" };
const RUN = "run-1";

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

function localRun(overrides: Record<string, unknown> = {}) {
  return { executor: "LOCAL_CLI", action: { workspaceId: "ws-1", project: null }, ...overrides };
}

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockResolvedValue([] as never);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("recordLocalRunUsage", () => {
  it("writes one own-key, zero-cost event for the run, and leaves the month's counter alone", async () => {
    db.agentRun.findUnique.mockResolvedValue(localRun() as never);

    const written = await recordLocalRunUsage(
      db,
      { runId: RUN, usage: { model: "claude-sonnet-5-5", inputTokens: 1200 } },
      { env: METER },
    );

    expect(written).toBe(true);
    expect(db.usageEvent.create).toHaveBeenCalledTimes(1);
    expect(db.usageEvent.create.mock.calls[0]?.[0]).toEqual({
      data: {
        workspaceId: "ws-1",
        source: "AGENT_RUN",
        modelId: "claude-sonnet-5-5",
        costMicros: 0,
        onOwnKey: true,
        refId: RUN,
      },
    });
    expect(db.workspaceUsagePeriod.upsert).not.toHaveBeenCalled();
    // The transaction holds the event and nothing else.
    expect(db.$transaction.mock.calls[0]?.[0]).toHaveLength(1);
  });

  it("uses the project's workspace when the action has none of its own", async () => {
    db.agentRun.findUnique.mockResolvedValue(
      localRun({ action: { workspaceId: null, project: { workspaceId: "ws-2" } } }) as never,
    );

    await recordLocalRunUsage(db, { runId: RUN }, { env: METER });

    expect(db.usageEvent.create.mock.calls[0]?.[0]).toMatchObject({ data: { workspaceId: "ws-2" } });
  });

  it.each([
    ["no usage at all", undefined],
    ["usage without a model", { inputTokens: 5 }],
    ["a model that is not a string", { model: { id: "claude" } }],
    ["an empty model", { model: "  " }],
  ])("records the run with no model for %s", async (_label, usage) => {
    db.agentRun.findUnique.mockResolvedValue(localRun() as never);

    await recordLocalRunUsage(db, { runId: RUN, usage }, { env: METER });

    expect(db.usageEvent.create.mock.calls[0]?.[0]).toMatchObject({ data: { modelId: null, costMicros: 0, onOwnKey: true } });
  });

  it("writes nothing for a hosted run: the dispatcher meters it", async () => {
    db.agentRun.findUnique.mockResolvedValue(localRun({ executor: "MASTRA" }) as never);

    expect(await recordLocalRunUsage(db, { runId: RUN }, { env: METER })).toBe(false);
    expect(db.usageEvent.create).not.toHaveBeenCalled();
  });

  it("writes nothing for a run that is gone, or whose action is in no workspace", async () => {
    db.agentRun.findUnique.mockResolvedValueOnce(null);
    expect(await recordLocalRunUsage(db, { runId: RUN }, { env: METER })).toBe(false);

    db.agentRun.findUnique.mockResolvedValueOnce(localRun({ action: { workspaceId: null, project: null } }) as never);
    expect(await recordLocalRunUsage(db, { runId: RUN }, { env: METER })).toBe(false);

    expect(db.usageEvent.create).not.toHaveBeenCalled();
  });

  it.each([
    ["not set", {}],
    ["off", { BILLING_MODE: "off" }],
  ])("does nothing, not even a read, while BILLING_MODE is %s", async (_label, env) => {
    expect(await recordLocalRunUsage(db, { runId: RUN }, { env })).toBe(false);
    expect(db.agentRun.findUnique).not.toHaveBeenCalled();
    expect(db.usageEvent.create).not.toHaveBeenCalled();
  });

  it("never throws when the database fails", async () => {
    db.agentRun.findUnique.mockRejectedValue(new Error("connection lost"));

    await expect(recordLocalRunUsage(db, { runId: RUN }, { env: METER })).resolves.toBe(false);
  });
});
