import { describe, it, expect } from "vitest";
import {
  groupTickets,
  NO_PILLAR_KEY,
  NO_PILLAR_LABEL,
  parseGroupBy,
  type GroupableTicket,
} from "../ticketGrouping";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

type Pillar = { id: string; name: string };

function pillar(id: string, name: string) {
  return { tag: { id, name, category: "pillar" as const } };
}

function label(name: string) {
  // a non-Pillar tag, must never affect Pillar grouping
  return { tag: { id: `lbl-${name}`, name, category: "label" as const } };
}

function ticket(id: string, pillars: Pillar[] = [], extraTags: Array<{ tag: { id: string; name: string; category: string | null } }> = []): GroupableTicket & { id: string } {
  return {
    id,
    tags: [...pillars.map((a) => pillar(a.id, a.name)), ...extraTags],
  };
}

const keys = (groups: Array<{ key: string }>) => groups.map((g) => g.key);
const labels = (groups: Array<{ label: string }>) => groups.map((g) => g.label);
const idsIn = (group: { items: Array<{ id: string }> }) => group.items.map((i) => i.id);

// ---------------------------------------------------------------------------

describe("groupTickets — pillar", () => {
  it("buckets a single Area per ticket under its Area group", () => {
    const tickets = [
      ticket("t1", [{ id: "a-api", name: "clear-api" }]),
      ticket("t2", [{ id: "a-api", name: "clear-api" }]),
    ];

    const groups = groupTickets(tickets, "pillar");

    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe("a-api");
    expect(groups[0]!.label).toBe("clear-api");
    expect(idsIn(groups[0]!)).toEqual(["t1", "t2"]);
  });

  it("places a ticket with multiple Areas in each of its Area groups", () => {
    const tickets = [
      ticket("t1", [
        { id: "a-api", name: "clear-api" },
        { id: "a-platform", name: "clear-platform" },
      ]),
      ticket("t2", [{ id: "a-api", name: "clear-api" }]),
    ];

    const groups = groupTickets(tickets, "pillar");

    const byKey = Object.fromEntries(groups.map((g) => [g.key, idsIn(g)]));
    expect(byKey["a-api"]).toEqual(["t1", "t2"]);
    expect(byKey["a-platform"]).toEqual(["t1"]);
  });

  it("collects tickets with no Area in a single 'No area' bucket", () => {
    const tickets = [
      ticket("t1"),
      ticket("t2", [], [label("frontend")]), // only a label -> still under no Pillar
      ticket("t4", [], [{ tag: { id: "old", name: "repo", category: "area" } }]), // the retired category is not a Pillar
      ticket("t3", [{ id: "a-api", name: "clear-api" }]),
    ];

    const groups = groupTickets(tickets, "pillar");

    const noPillar = groups.find((g) => g.key === NO_PILLAR_KEY);
    expect(noPillar).toBeDefined();
    expect(noPillar!.label).toBe(NO_PILLAR_LABEL);
    expect(idsIn(noPillar!)).toEqual(["t1", "t2", "t4"]);
  });

  it("orders Area groups alphabetically with 'No area' pinned last", () => {
    const tickets = [
      ticket("t1", [{ id: "a-platform", name: "clear-platform" }]),
      ticket("t2"), // no area
      ticket("t3", [{ id: "a-api", name: "clear-api" }]),
      ticket("t4", [{ id: "a-pipeline", name: "clear-pipeline" }]),
    ];

    const groups = groupTickets(tickets, "pillar");

    expect(labels(groups)).toEqual([
      "clear-api",
      "clear-pipeline",
      "clear-platform",
      NO_PILLAR_LABEL,
    ]);
  });

  it("sorts alphabetically case-insensitively", () => {
    const tickets = [
      ticket("t1", [{ id: "z", name: "Zebra" }]),
      ticket("t2", [{ id: "a", name: "apple" }]),
      ticket("t3", [{ id: "m", name: "Mango" }]),
    ];

    expect(labels(groupTickets(tickets, "pillar"))).toEqual(["apple", "Mango", "Zebra"]);
  });

  it("returns an empty array for empty input", () => {
    expect(groupTickets([], "pillar")).toEqual([]);
  });
});

describe("groupTickets — pillar through the epic", () => {
  it("puts a ticket under its epic's Pillars as well as its own, once each", () => {
    const tickets = [
      {
        id: "t1",
        tags: [pillar("p-devops", "DevOps")],
        epic: { name: "Observability", tags: [pillar("p-devops", "DevOps"), pillar("p-eng", "Engineering")] },
      },
      { id: "t2", tags: [], epic: { name: "Onboarding", tags: [] } },
    ];

    const groups = groupTickets(tickets, "pillar");

    expect(labels(groups)).toEqual(["DevOps", "Engineering", NO_PILLAR_LABEL]);
    expect(idsIn(groups[0]!)).toEqual(["t1"]);
    expect(idsIn(groups[1]!)).toEqual(["t1"]);
    expect(idsIn(groups[2]!)).toEqual(["t2"]);
  });
});

describe("groupTickets — pillar through the feature", () => {
  it("puts a ticket under its feature's Pillars too, once each, and never under its labels", () => {
    const tickets = [
      {
        id: "t1",
        tags: [],
        epic: { name: "Observability", tags: [pillar("p-devops", "DevOps")] },
        feature: { tags: [pillar("p-devops", "DevOps"), pillar("p-rel", "Reliability")] },
      },
      { id: "t2", tags: [], epic: null, feature: { tags: [pillar("p-rel", "Reliability")] } },
      { id: "t3", tags: [], epic: null, feature: { tags: [label("frontend")] } },
    ];

    const groups = groupTickets(tickets, "pillar");

    expect(labels(groups)).toEqual(["DevOps", "Reliability", NO_PILLAR_LABEL]);
    expect(idsIn(groups[0]!)).toEqual(["t1"]);
    expect(idsIn(groups[1]!)).toEqual(["t1", "t2"]);
    expect(idsIn(groups[2]!)).toEqual(["t3"]);
  });
});

describe("parseGroupBy", () => {
  it("reads the retired 'area' grouping as 'pillar'", () => {
    expect(parseGroupBy("area")).toBe("pillar");
  });

  it("keeps known values and drops unknown ones", () => {
    expect(parseGroupBy("status")).toBe("status");
    expect(parseGroupBy("nonsense")).toBeUndefined();
    expect(parseGroupBy(undefined)).toBeUndefined();
  });
});

describe("groupTickets — non-pillar fields are unaffected (single-membership)", () => {
  it("groups by status with one bucket per ticket", () => {
    const tickets = [
      { id: "t1", status: "IN_PROGRESS" },
      { id: "t2", status: "IN_PROGRESS" },
      { id: "t3", status: "DONE" },
    ];

    const groups = groupTickets(tickets, "status");

    expect(keys(groups)).toEqual(["IN_PROGRESS", "DONE"]);
    expect(idsIn(groups[0]!)).toEqual(["t1", "t2"]);
    expect(idsIn(groups[1]!)).toEqual(["t3"]);
  });

  it("'none' returns a single unlabelled bucket with every ticket", () => {
    const tickets = [{ id: "t1" }, { id: "t2" }];
    const groups = groupTickets(tickets, "none");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe("all");
    expect(groups[0]!.label).toBe("");
    expect(idsIn(groups[0]!)).toEqual(["t1", "t2"]);
  });

  it("pins 'No cycle' last when grouping by cycle", () => {
    const tickets = [
      { id: "t1", cycle: null },
      { id: "t2", cycle: { name: "Cycle 1", status: "ACTIVE", startDate: "2026-01-01" } },
    ];
    const groups = groupTickets(tickets, "cycle");
    expect(keys(groups)).toEqual(["Cycle 1", "No cycle"]);
  });
});
