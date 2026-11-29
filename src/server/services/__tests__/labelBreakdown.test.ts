import { describe, expect, it } from "vitest";
import { computeLabelBreakdown, type BreakdownTag } from "../labelBreakdown";

const bug: BreakdownTag = { id: "bug", name: "Bug", color: "avatar-red", category: null };
const ui: BreakdownTag = { id: "ui", name: "UI", color: "avatar-blue", category: "label" };
const growth: BreakdownTag = { id: "growth", name: "Growth", color: "avatar-green", category: "pillar" };

describe("computeLabelBreakdown", () => {
  it("splits a multi-label ticket evenly so slices sum to the total", () => {
    const { labels } = computeLabelBreakdown(
      [
        { id: "t1", points: 4, counted: true, tags: [bug, ui] },
        { id: "t2", points: 2, counted: true, tags: [bug] },
      ],
      [{ ticketId: "t1", minutes: 60 }],
    );

    expect(labels.totals).toEqual({ tickets: 2, points: 6, minutes: 60 });
    expect(labels.multiTaggedTickets).toBe(1);
    const byId = Object.fromEntries(labels.slices.map((s) => [s.tagId, s]));
    expect(byId.bug).toMatchObject({ tickets: 1.5, points: 4, minutes: 30, taggedTickets: 2 });
    expect(byId.ui).toMatchObject({ tickets: 0.5, points: 2, minutes: 30, taggedTickets: 1 });
    const sum = labels.slices.reduce((n, s) => n + s.tickets, 0);
    expect(sum).toBe(labels.totals.tickets);
  });

  it("keeps labels and Pillars apart, each with its own untagged slice last", () => {
    const { labels, pillars } = computeLabelBreakdown(
      [
        { id: "t1", points: null, counted: true, tags: [growth] },
        { id: "t2", points: null, counted: true, tags: [bug] },
      ],
      [],
    );

    expect(labels.slices.map((s) => s.name)).toEqual(["Bug", "No label"]);
    expect(pillars.slices.map((s) => s.name)).toEqual(["Growth", "No Pillar"]);
    expect(pillars.slices.at(-1)?.tagId).toBeNull();
  });

  it("counts time on an uncounted ticket without counting the ticket", () => {
    const { labels } = computeLabelBreakdown(
      [{ id: "t1", points: 3, counted: false, tags: [ui] }],
      [
        { ticketId: "t1", minutes: 45 },
        { ticketId: "t1", minutes: 15 },
      ],
    );

    expect(labels.totals).toEqual({ tickets: 0, points: 0, minutes: 60 });
    expect(labels.slices).toEqual([
      expect.objectContaining({ tagId: "ui", tickets: 0, minutes: 60, taggedTickets: 0, timedTickets: 1 }),
    ]);
  });

  it("drops uncounted tickets with no time", () => {
    const { labels } = computeLabelBreakdown(
      [{ id: "t1", points: 3, counted: false, tags: [ui] }],
      [],
    );
    expect(labels.slices).toEqual([]);
  });

  it("counts a Pillar once when a ticket carries it and inherits it from its Epic", () => {
    const { pillars } = computeLabelBreakdown(
      [{ id: "t1", points: 2, counted: true, tags: [growth, growth] }],
      [],
    );
    expect(pillars.multiTaggedTickets).toBe(0);
    expect(pillars.slices).toEqual([
      expect.objectContaining({ tagId: "growth", tickets: 1, points: 2, taggedTickets: 1 }),
    ]);
  });
});
