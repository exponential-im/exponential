/**
 * Tests for the Metrics page's machine-filed switch (ADR-0047, amendment of
 * 2026-12-08): every service function that takes `excludeMachineFiled` leaves
 * out the tickets Errol created when it is on, and issues exactly the queries
 * it always issued when it is off.
 */

import { describe, it, expect, vi } from "vitest";

vi.hoisted(() => {
  process.env.AUTH_SECRET ??= "test-secret-for-unit-tests";
  process.env.SKIP_ENV_VALIDATION ??= "true";
  process.env.NODE_ENV ??= "test";
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.DATABASE_ENCRYPTION_KEY ??= "0".repeat(64);
});

import type { PrismaClient } from "@prisma/client";
import { SprintAnalyticsService } from "../SprintAnalyticsService";

const ERROL = "errol-id";
const ON = { excludeMachineFiled: true } as const;

type Where = Record<string, unknown>;
type Row = Record<string, unknown>;

/** Undated, so the PR / commit / time lookups (which need a window) are skipped. */
const CYCLES = [
  { id: "c1", name: "Cycle 1", status: "COMPLETED", startDate: null, endDate: null, createdAt: new Date("2026-01-01") },
  { id: "c2", name: "Cycle 2", status: "ACTIVE", startDate: null, endDate: null, createdAt: new Date("2026-01-02") },
];

/**
 * A Prisma stub where every model answers `findMany` with `[]` unless a
 * handler is given. `errol: false` models a deployment where nothing has been
 * machine-filed yet, so the Errol user row does not exist.
 */
function makeService(opts: {
  tickets?: (where: Where) => Row[];
  events?: Row[];
  errol?: boolean;
  cycles?: Row[];
  eventsFindMany?: ReturnType<typeof vi.fn>;
  tag?: Row | null;
}) {
  const ticketFindMany = vi.fn((args: { where: Where }) =>
    Promise.resolve(opts.tickets?.(args.where) ?? []),
  );
  const userFindUnique = vi.fn().mockResolvedValue(opts.errol === false ? null : { id: ERROL });
  const timeEntryFindMany = vi.fn().mockResolvedValue([]);
  const tagFindFirst = vi.fn().mockResolvedValue(opts.tag ?? null);
  const models: Record<string, Record<string, unknown>> = {
    ticket: { findMany: ticketFindMany },
    user: { findUnique: userFindUnique, findMany: vi.fn().mockResolvedValue([]) },
    list: {
      findMany: vi.fn().mockResolvedValue(opts.cycles ?? CYCLES),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ ...CYCLES[0], workspaceId: "ws-1" }),
    },
    workspace: { findUnique: vi.fn().mockResolvedValue({ effortUnit: "T_SHIRT" }) },
    workspaceActivityEvent: {
      findMany: opts.eventsFindMany ?? vi.fn().mockResolvedValue(opts.events ?? []),
    },
    timeEntry: { findMany: timeEntryFindMany },
    tag: { findFirst: tagFindFirst },
  };
  const prisma = new Proxy(models, {
    get: (target, model: string) =>
      target[model] ?? { findMany: vi.fn().mockResolvedValue([]) },
  });
  return {
    service: new SprintAnalyticsService(prisma as unknown as PrismaClient),
    ticketFindMany,
    userFindUnique,
    timeEntryFindMany,
    tagFindFirst,
  };
}

const ticketWhere = (mock: ReturnType<typeof makeService>["ticketFindMany"], call = 0) =>
  mock.mock.calls[call]![0].where;

describe("machine-filed switch: getCycleTicketMetrics", () => {
  it("adds the creator clause when on, and looks Errol up by email", async () => {
    const { service, ticketFindMany, userFindUnique } = makeService({});
    await service.getCycleTicketMetrics("c1", ON);
    expect(ticketWhere(ticketFindMany)).toMatchObject({
      cycleId: "c1",
      createdById: { not: ERROL },
    });
    expect(userFindUnique).toHaveBeenCalledWith({
      where: { email: "errol@bots.exponential.im" },
      select: { id: true },
    });
  });

  it("combines with the member filter", async () => {
    const { service, ticketFindMany } = makeService({});
    await service.getCycleTicketMetrics("c1", { ...ON, memberIds: ["u1"] });
    expect(ticketWhere(ticketFindMany)).toEqual({
      cycleId: "c1",
      assigneeId: { in: ["u1"] },
      createdById: { not: ERROL },
    });
  });

  it("issues the same query as before when off, with no Errol lookup", async () => {
    const { service, ticketFindMany, userFindUnique } = makeService({});
    await service.getCycleTicketMetrics("c1");
    await service.getCycleTicketMetrics("c1", { excludeMachineFiled: false });
    expect(ticketWhere(ticketFindMany, 0)).toEqual({ cycleId: "c1" });
    expect(ticketWhere(ticketFindMany, 1)).toEqual({ cycleId: "c1" });
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("leaves nothing out when Errol does not exist", async () => {
    const { service, ticketFindMany } = makeService({ errol: false });
    await service.getCycleTicketMetrics("c1", ON);
    expect(ticketWhere(ticketFindMany)).toEqual({ cycleId: "c1" });
  });
});

describe("machine-filed switch: getAllCyclesMetrics", () => {
  const tickets = () => [
    { cycleId: "c1", status: "DONE", points: 2, assigneeId: "u1", createdById: "u1" },
    { cycleId: "c1", status: "DONE", points: 1, assigneeId: "u1", createdById: ERROL },
    // Cycle 2 holds only a machine-filed ticket.
    { cycleId: "c2", status: "DONE", points: 5, assigneeId: "u2", createdById: ERROL },
  ];

  it("counts every ticket when off", async () => {
    const { service } = makeService({ tickets });
    const result = await service.getAllCyclesMetrics("ws-1");
    expect(result.totalTickets).toBe(3);
    expect(result.completedPoints).toBe(8);
  });

  it("drops Errol's tickets when on, and keeps the cycle on the chart at zero", async () => {
    const { service } = makeService({ tickets });
    const result = await service.getAllCyclesMetrics("ws-1", ON);
    expect(result.totalTickets).toBe(1);
    expect(result.completedPoints).toBe(2);
    expect(result.cycles.map((c) => [c.cycleId, c.totalTickets])).toEqual([
      ["c1", 1],
      ["c2", 0],
    ]);
  });

  it("works together with the member filter", async () => {
    const { service } = makeService({ tickets });
    const result = await service.getAllCyclesMetrics("ws-1", { ...ON, memberIds: ["u2"] });
    expect(result.totalTickets).toBe(0);
  });
});

describe("machine-filed switch: getContributions", () => {
  const tickets = () => [
    { cycleId: "c1", status: "DONE", points: 2, assigneeId: "u1", createdById: "u1" },
    { cycleId: "c1", status: "DONE", points: 1, assigneeId: "u1", createdById: ERROL },
    { cycleId: "c1", status: "BACKLOG", points: null, assigneeId: null, createdById: ERROL },
  ];
  const assigned = (rows: { userId: string | null; assignedTickets: number }[]) =>
    Object.fromEntries(rows.map((r) => [r.userId ?? "unassigned", r.assignedTickets]));

  it("counts every ticket when off", async () => {
    const { service, userFindUnique } = makeService({ tickets });
    const result = await service.getContributions("ws-1");
    expect(assigned(result.rows)).toMatchObject({ u1: 2, unassigned: 1 });
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("drops Errol's tickets from every row when on", async () => {
    const { service } = makeService({ tickets });
    const result = await service.getContributions("ws-1", undefined, ON);
    const counts = assigned(result.rows);
    expect(counts.u1).toBe(1);
    expect(counts.unassigned ?? 0).toBe(0);
  });
});

describe("machine-filed switch: getContributions time", () => {
  // Dated, so the time lookup runs.
  const cycles = [
    { ...CYCLES[0], startDate: new Date("2026-01-01"), endDate: new Date("2026-01-14") },
  ];
  const tickets = () => [
    { cycleId: "c1", status: "DONE", points: 1, assigneeId: "u1", createdById: "u1" },
  ];
  const timeWhere = (mock: ReturnType<typeof makeService>["timeEntryFindMany"]) =>
    (mock.mock.calls[0]![0] as { where: Where }).where;

  it("leaves out time logged on Errol's tickets when on, and keeps time with no ticket", async () => {
    const { service, timeEntryFindMany } = makeService({ tickets, cycles });
    await service.getContributions("ws-1", undefined, ON);
    // NOT over the relation: an Action with no ticket does not match it.
    expect(timeWhere(timeEntryFindMany)).toMatchObject({
      workspaceId: "ws-1",
      NOT: { action: { ticket: { createdById: ERROL } } },
    });
  });

  it("does not restrict the time query when off", async () => {
    const { service, timeEntryFindMany } = makeService({ tickets, cycles });
    await service.getContributions("ws-1");
    expect(timeWhere(timeEntryFindMany)).not.toHaveProperty("NOT");
  });
});

describe("machine-filed switch: getLabelBreakdown and getLabelTrend", () => {
  it("scopes the tickets and the time on them when on", async () => {
    const { service, ticketFindMany, timeEntryFindMany } = makeService({});
    await service.getLabelBreakdown("ws-1", { ...ON, cycleId: "c1", memberIds: ["u1"] });
    const scope = {
      cycleId: "c1",
      product: { workspaceId: "ws-1" },
      createdById: { not: ERROL },
    };
    expect(ticketWhere(ticketFindMany)).toMatchObject({ ...scope, assigneeId: { in: ["u1"] } });
    const timeWhere = (timeEntryFindMany.mock.calls[0]![0] as { where: Where }).where;
    expect(timeWhere).toMatchObject({ action: { ticket: scope }, userId: { in: ["u1"] } });
  });

  it("keeps the old breakdown scope when off", async () => {
    const { service, ticketFindMany, userFindUnique } = makeService({});
    await service.getLabelBreakdown("ws-1");
    await service.getLabelBreakdown("ws-1", { cycleId: "c1" });
    expect(ticketWhere(ticketFindMany, 0)).not.toHaveProperty("createdById");
    expect(ticketWhere(ticketFindMany, 0)).toMatchObject({ product: { workspaceId: "ws-1" } });
    expect(ticketWhere(ticketFindMany, 0)).not.toHaveProperty("cycleId");
    expect(ticketWhere(ticketFindMany, 1)).toMatchObject({ cycleId: "c1" });
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("scopes the per-cycle trend the same way", async () => {
    const { service, ticketFindMany } = makeService({});
    await service.getLabelTrend("ws-1", ON);
    await service.getLabelTrend("ws-1");
    expect(ticketWhere(ticketFindMany, 0)).toMatchObject({ createdById: { not: ERROL } });
    expect(ticketWhere(ticketFindMany, 1)).not.toHaveProperty("createdById");
  });
});

describe("machine-filed switch: getDeliveryFlow", () => {
  it("adds the creator clause when on and not when off", async () => {
    const { service, ticketFindMany, userFindUnique } = makeService({});
    await service.getDeliveryFlow("ws-1", { ...ON, memberIds: ["u1"] });
    expect(ticketWhere(ticketFindMany, 0)).toMatchObject({
      product: { workspaceId: "ws-1" },
      assigneeId: { in: ["u1"] },
      createdById: { not: ERROL },
    });
    expect(userFindUnique).toHaveBeenCalledTimes(1);

    await service.getDeliveryFlow("ws-1");
    expect(ticketWhere(ticketFindMany, 1)).not.toHaveProperty("createdById");
    expect(userFindUnique).toHaveBeenCalledTimes(1);
  });
});

describe("getBugFlow", () => {
  const closedBug = (id: string, updatedAt: Date) => ({
    id,
    status: "DONE",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    completedAt: null,
    updatedAt,
  });

  it("loads the workspace's BUG tickets, with the member filter and the switch", async () => {
    const { service, ticketFindMany } = makeService({});
    await service.getBugFlow("ws-1", { ...ON, memberIds: ["u1"] });
    expect(ticketWhere(ticketFindMany)).toEqual({
      product: { workspaceId: "ws-1" },
      type: "BUG",
      assigneeId: { in: ["u1"] },
      createdById: { not: ERROL },
    });
  });

  it("counts every bug when the switch is off, with no Errol lookup", async () => {
    const { service, ticketFindMany, userFindUnique } = makeService({});
    const flow = await service.getBugFlow("ws-1");
    expect(ticketWhere(ticketFindMany)).toEqual({ product: { workspaceId: "ws-1" }, type: "BUG" });
    expect(userFindUnique).not.toHaveBeenCalled();
    expect(flow).toMatchObject({ weeks: 12, totalBugs: 0, openNow: 0 });
  });

  it("reads status events only for bugs saved inside the window, open or closed", async () => {
    const now = Date.now();
    const eventsFindMany = vi.fn().mockResolvedValue([
      { entityId: "recent", metadata: { to: "DONE" }, createdAt: new Date(now - 3_600_000) },
    ]);
    const { service } = makeService({
      tickets: () => [
        closedBug("recent", new Date(now - 1_800_000)),
        closedBug("long-closed", new Date("2026-01-02T00:00:00Z")),
        { ...closedBug("open", new Date()), status: "IN_PROGRESS" },
      ],
      eventsFindMany,
    });

    const flow = await service.getBugFlow("ws-1", { weeks: 8 });

    expect((eventsFindMany.mock.calls[0]![0] as { where: Where }).where).toEqual({
      workspaceId: "ws-1",
      entityType: "ticket",
      entityId: { in: ["recent", "open"] },
      action: "status_changed",
    });
    expect(flow.backlog.openAtWeekEnd.at(-1)?.open).toBe(flow.openNow);
    expect(flow).toMatchObject({
      weeks: 8,
      totalBugs: 3,
      openNow: 1,
      closedInWindow: 1,
      closedByFallback: 0,
    });
  });
});

describe("getBugFlow: label filter", () => {
  const LABEL = { id: "t1", name: "prod-bug", createdAt: new Date("2026-01-01T00:00:00Z") };
  const openBug = (id: string, tagIds: string[]) => ({
    id,
    status: "IN_PROGRESS",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    completedAt: null,
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    tags: tagIds.map((tagId) => ({ tagId })),
  });

  it("counts only the bugs with the picked label, and returns the label", async () => {
    const { service, ticketFindMany } = makeService({
      tag: LABEL,
      tickets: () => [openBug("a", ["t1"]), openBug("b", ["t2"]), openBug("c", [])],
    });
    const flow = await service.getBugFlow("ws-1", { labelId: "t1" });
    expect(flow).toMatchObject({ totalBugs: 1, openNow: 1, label: LABEL });
    const select = (ticketFindMany.mock.calls[0]![0] as { select: Row }).select;
    expect(select).toHaveProperty("tags");
  });

  it("looks the label up among the labels the picker lists: no archived label, no Pillar", async () => {
    const { service, tagFindFirst } = makeService({ tag: LABEL });
    await service.getBugFlow("ws-1", { labelId: "t1" });
    expect((tagFindFirst.mock.calls[0]![0] as { where: Row }).where).toEqual({
      id: "t1",
      archivedAt: null,
      AND: [
        { OR: [{ workspaceId: "ws-1" }, { workspaceId: null }] },
        { OR: [{ category: null }, { category: { not: "pillar" } }] },
      ],
    });
  });

  it("falls back to every bug when the label is not found", async () => {
    const { service, ticketFindMany } = makeService({
      tag: null,
      tickets: () => [openBug("a", []), openBug("b", [])],
    });
    const flow = await service.getBugFlow("ws-1", { labelId: "gone" });
    expect(flow).toMatchObject({ totalBugs: 2, label: null });
    expect((ticketFindMany.mock.calls[0]![0] as { select: Row }).select).not.toHaveProperty("tags");
  });
});

describe("getMachineFiledSummary", () => {
  const hour = 3_600_000;
  const flowRow = (id: string, completedAt: Date) => ({
    id,
    status: "DONE",
    completedAt,
    updatedAt: new Date(),
    points: null,
    number: 1,
    shortId: null,
    title: "t",
    product: { slug: "p", name: "P", funTicketIds: false },
  });

  it("counts Errol's tickets created or completed in the window, each once", async () => {
    const now = Date.now();
    const { service, ticketFindMany } = makeService({
      tickets: (where) =>
        "createdAt" in where
          ? [{ id: "a" }, { id: "b" }]
          : [
              // Created and completed in the window: counted once.
              flowRow("a", new Date(now - 2 * hour)),
              // Created before the window, completed in it.
              flowRow("c", new Date(now - 3 * hour)),
              // Edited in the window but finished long ago: not counted.
              flowRow("old", new Date("2020-01-01T00:00:00Z")),
            ],
    });

    const result = await service.getMachineFiledSummary("ws-1", { memberIds: ["u1"] });

    expect(result).toEqual({ weeks: 12, tickets: 3, created: 2, completed: 2 });
    for (const call of ticketFindMany.mock.calls) {
      expect(call[0].where).toMatchObject({
        product: { workspaceId: "ws-1" },
        createdById: ERROL,
        assigneeId: { in: ["u1"] },
      });
    }
  });

  it("is all zeros, with no ticket query, when Errol does not exist", async () => {
    const { service, ticketFindMany } = makeService({ errol: false });
    expect(await service.getMachineFiledSummary("ws-1", { weeks: 8 })).toEqual({
      weeks: 8,
      tickets: 0,
      created: 0,
      completed: 0,
    });
    expect(ticketFindMany).not.toHaveBeenCalled();
  });
});

describe("getLabelBreakdown: Pillars a ticket takes from its epic and feature", () => {
  const tag = (id: string, category: string | null) => ({
    tag: { id, name: id, color: "avatar-blue", category },
  });

  it("counts the feature's Pillars once, and never the epic's or feature's labels", async () => {
    const { service, ticketFindMany } = makeService({
      tickets: () => [
        {
          id: "t1",
          points: 3,
          cycleId: null,
          tags: [],
          epic: { tags: [tag("reliability", "pillar"), tag("epic-label", null)] },
          feature: { tags: [tag("reliability", "pillar"), tag("feature-label", null)] },
        },
        {
          id: "t2",
          points: 2,
          cycleId: null,
          tags: [],
          epic: null,
          feature: { tags: [tag("delivery", "pillar")] },
        },
      ],
    });

    const result = await service.getLabelBreakdown("ws-1");

    const select = (ticketFindMany.mock.calls[0]![0] as { select: Row }).select;
    expect(select).toHaveProperty("feature");
    const pillars = Object.fromEntries(result.pillars.slices.map((s) => [s.tagId, s.taggedTickets]));
    expect(pillars).toEqual({ reliability: 1, delivery: 1 });
    expect(result.pillars.multiTaggedTickets).toBe(0);
    expect(result.labels.slices.map((s) => s.tagId)).toEqual([null]);
  });
});
