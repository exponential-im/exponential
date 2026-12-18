import { describe, expect, it } from "vitest";
import type { Ceremony, CeremonyOccurrence, PrismaClient } from "@prisma/client";
import { mockDeep } from "vitest-mock-extended";
import { loadRuleScopedProjectIds, ruleScopedProjectsWhere, scopeProjectIds } from "../scope";
import { linkedProjectsSection } from "../sections/linked_projects";
import { decisionsPendingSection } from "../sections/decisions_pending";
import type { SectionContext } from "../types";

const at = new Date("2026-12-11T10:00:00Z");

function ceremony(over: Partial<Ceremony> = {}): Ceremony {
  return { id: "cer-1", workspaceId: "ws-1", productId: null, teamId: null, includeActiveProjects: true, ...over } as Ceremony;
}

describe("ruleScopedProjectsWhere", () => {
  it("is null when the ceremony does not use the rule", () => {
    expect(ruleScopedProjectsWhere(ceremony({ includeActiveProjects: false }), at)).toBeNull();
  });

  it("is null for a ceremony with a product or a team, which stays scoped to its own projects", () => {
    expect(ruleScopedProjectsWhere(ceremony({ productId: "prod-1" }), at)).toBeNull();
    expect(ruleScopedProjectsWhere(ceremony({ teamId: "team-1" }), at)).toBeNull();
  });

  it("matches the workspace's ACTIVE unrestricted projects that are high priority, ending, or recently active", () => {
    expect(ruleScopedProjectsWhere(ceremony(), at)).toEqual({
      workspaceId: "ws-1",
      status: "ACTIVE",
      AND: [
        { OR: [{ isRestricted: false }, { isPublic: true }] },
        {
          OR: [
            { priority: { in: ["HIGH"] } },
            // 30 days after the meeting; an end date already passed matches too.
            { endDate: { lte: new Date("2027-01-10T10:00:00Z") } },
            // 14 days before the meeting.
            { activities: { some: { changedAt: { gte: new Date("2026-11-27T10:00:00Z") } } } },
            { updates: { some: { createdAt: { gte: new Date("2026-11-27T10:00:00Z") } } } },
          ],
        },
      ],
    });
  });
});

describe("loadRuleScopedProjectIds", () => {
  it("runs no query when the ceremony does not use the rule", async () => {
    const db = mockDeep<PrismaClient>();
    expect(await loadRuleScopedProjectIds(db, ceremony({ includeActiveProjects: false }), at)).toEqual([]);
    expect(db.project.findMany).not.toHaveBeenCalled();
  });

  it("returns the matching projects' ids", async () => {
    const db = mockDeep<PrismaClient>();
    db.project.findMany.mockResolvedValue([{ id: "p-bid" }, { id: "p-gtm" }] as never);
    expect(await loadRuleScopedProjectIds(db, ceremony(), at)).toEqual(["p-bid", "p-gtm"]);
  });
});

describe("scopeProjectIds", () => {
  it("is the linked projects when the rule added none", () => {
    expect(scopeProjectIds({ projectIds: ["p-1"] })).toEqual(["p-1"]);
    expect(scopeProjectIds({ projectIds: ["p-1"], ruleProjectIds: [] })).toEqual(["p-1"]);
  });

  it("adds the rule's projects once each", () => {
    expect(scopeProjectIds({ projectIds: ["p-1", "p-2"], ruleProjectIds: ["p-2", "p-3"] })).toEqual(["p-1", "p-2", "p-3"]);
  });
});

describe("sections read the rule's projects", () => {
  function ctx(db: PrismaClient, over: Partial<SectionContext> = {}): SectionContext {
    return {
      db,
      workspaceId: "ws-1",
      ceremony: ceremony(),
      occurrence: { id: "occ-1", scheduledStart: at } as CeremonyOccurrence,
      previousOccurrence: null,
      participantUserIds: [],
      projectIds: [],
      ruleProjectIds: ["p-bid"],
      now: at,
      workspacePath: "/w/syntrofi",
      ...over,
    };
  }

  it("linked_projects lists a project the rule added although nothing is linked", async () => {
    const db = mockDeep<PrismaClient>();
    db.project.findMany.mockResolvedValue([] as never);
    await linkedProjectsSection.run(ctx(db), { key: "auto_linked_projects", type: "linked_projects", title: "Projects" });
    expect(db.project.findMany.mock.calls[0]![0]!.where).toEqual({ workspaceId: "ws-1", OR: [{ id: { in: ["p-bid"] } }], status: "ACTIVE" });
  });

  it("decisions_pending raises the Decisions of a project the rule added", async () => {
    const db = mockDeep<PrismaClient>();
    db.decision.findMany.mockResolvedValue([] as never);
    await decisionsPendingSection.run(ctx(db, { projectIds: ["p-1"] }), { key: "dec", type: "decisions_pending", title: "Decisions" });
    const and = db.decision.findMany.mock.calls[0]![0]!.where!.AND as unknown[];
    expect(and[1]).toEqual({ OR: [{ projectId: { in: ["p-1", "p-bid"] } }, { projectId: null }] });
  });
});
