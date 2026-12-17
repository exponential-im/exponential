/**
 * Unit tests for workspace ticket label rules (#1007). Mocked Prisma: these
 * cover matching, the add-only write and the no-Pillar warning.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import {
  applyTicketLabelRules,
  changedRuleKinds,
  matchLabelRules,
  normaliseRuleMatch,
  repoFromUrl,
  ticketLabelWarnings,
  type LabelRuleTicket,
} from "../ticketLabelRules";
import { isMissingPillar } from "~/lib/pillars/missingPillar";

const WS = "ws-clear";
const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

function ticket(overrides: Partial<LabelRuleTicket> = {}): LabelRuleTicket {
  return { productId: "prod-clear", type: "FEATURE", epicId: null, prUrl: null, ...overrides };
}

// The CLEAR rubric's "Rules in Exponential", as stored rows.
const CLEAR_RULES = [
  { kind: "REPO", match: "clear-initiative/clear-api", tagId: "t-clear-api" },
  { kind: "REPO", match: "clear-initiative/clear-mcp", tagId: "t-clear-mcp" },
  { kind: "TYPE", match: "BUG", tagId: "t-bug" },
  { kind: "EPIC", match: "epic-observability", tagId: "t-reliability" },
  { kind: "PRODUCT", match: "prod-clear", tagId: "t-clear" },
] as const;

describe("repoFromUrl", () => {
  it("reads owner/name from GitHub PR, tree and clone URLs", () => {
    expect(repoFromUrl("https://github.com/CLEAR-Initiative/clear-api/pull/412")).toBe(
      "clear-initiative/clear-api",
    );
    expect(repoFromUrl("https://github.com/acme/web/tree/feat/x")).toBe("acme/web");
    expect(repoFromUrl("git@github.com:acme/web.git")).toBe("acme/web");
  });

  it("reads owner/name from a GitHub API URL", () => {
    expect(repoFromUrl("https://api.github.com/repos/acme/web/pulls/12")).toBe("acme/web");
    expect(repoFromUrl("https://api.github.com/users/acme")).toBeNull();
  });

  it("reads a URL stored without a scheme", () => {
    expect(repoFromUrl("github.com/acme/web/pull/1")).toBe("acme/web");
    expect(repoFromUrl("feat/my-branch")).toBeNull();
  });

  it("checks the host, not just the text", () => {
    expect(repoFromUrl("https://evil.example/github.com/acme/web")).toBeNull();
    expect(repoFromUrl("https://notgithub.com/acme/web")).toBeNull();
  });

  it("returns null for anything that is not a GitHub repo URL", () => {
    expect(repoFromUrl(null)).toBeNull();
    expect(repoFromUrl("https://gitlab.com/acme/web/-/merge_requests/1")).toBeNull();
    expect(repoFromUrl("feat/my-branch")).toBeNull();
  });
});

describe("normaliseRuleMatch", () => {
  it("stores a repo as lowercase owner/name, from a name or a URL", () => {
    expect(normaliseRuleMatch("REPO", " CLEAR-Initiative/clear-api ")).toBe("clear-initiative/clear-api");
    expect(normaliseRuleMatch("REPO", "https://github.com/CLEAR-Initiative/clear-api")).toBe(
      "clear-initiative/clear-api",
    );
    expect(normaliseRuleMatch("REPO", "clear-api")).toBeNull();
  });

  it("uppercases a type and keeps ids as given", () => {
    expect(normaliseRuleMatch("TYPE", "bug")).toBe("BUG");
    expect(normaliseRuleMatch("EPIC", "cmx123")).toBe("cmx123");
    expect(normaliseRuleMatch("PRODUCT", "  ")).toBeNull();
  });
});

describe("matchLabelRules", () => {
  it("REPO: matches the repo in the PR URL, case-insensitively", () => {
    const tags = matchLabelRules(
      CLEAR_RULES,
      ticket({ prUrl: "https://github.com/CLEAR-Initiative/clear-api/pull/9" }),
    );
    expect(tags).toContain("t-clear-api");
    expect(tags).not.toContain("t-clear-mcp");
  });

  it("REPO: no PR URL, no repo label", () => {
    expect(matchLabelRules(CLEAR_RULES, ticket())).not.toContain("t-clear-api");
  });

  it("TYPE: a BUG gets the bug label, a FEATURE does not", () => {
    expect(matchLabelRules(CLEAR_RULES, ticket({ type: "BUG" }))).toContain("t-bug");
    expect(matchLabelRules(CLEAR_RULES, ticket({ type: "FEATURE" }))).not.toContain("t-bug");
  });

  it("EPIC: the epic's Pillar is added", () => {
    expect(matchLabelRules(CLEAR_RULES, ticket({ epicId: "epic-observability" }))).toContain(
      "t-reliability",
    );
    expect(matchLabelRules(CLEAR_RULES, ticket({ epicId: "epic-other" }))).not.toContain(
      "t-reliability",
    );
  });

  it("PRODUCT: the product's label is added", () => {
    expect(matchLabelRules(CLEAR_RULES, ticket())).toContain("t-clear");
    expect(matchLabelRules(CLEAR_RULES, ticket({ productId: "prod-x" }))).not.toContain("t-clear");
  });

  it("runs only the given kinds", () => {
    const tags = matchLabelRules(
      CLEAR_RULES,
      ticket({ type: "BUG", epicId: "epic-observability" }),
      new Set(["EPIC"]),
    );
    expect(tags).toEqual(["t-reliability"]);
  });
});

describe("changedRuleKinds", () => {
  it("returns the kinds whose field changed", () => {
    const before = ticket({ type: "FEATURE", epicId: null });
    expect([...changedRuleKinds(before, { ...before, type: "BUG", epicId: "e1" })].sort()).toEqual([
      "EPIC",
      "TYPE",
    ]);
    expect(changedRuleKinds(before, { ...before }).size).toBe(0);
    expect([...changedRuleKinds(before, { prUrl: "https://github.com/a/b/pull/1" })]).toEqual(["REPO"]);
  });
});

describe("applyTicketLabelRules", () => {
  beforeEach(() => mockReset(db));

  it("adds the matching tags the ticket does not carry yet", async () => {
    db.ticketLabelRule.findMany.mockResolvedValue(CLEAR_RULES as never);
    db.ticketTag.findMany.mockResolvedValue([{ tagId: "t-clear" }] as never);

    const result = await applyTicketLabelRules(db, {
      ticketId: "tk-1",
      workspaceId: WS,
      ticket: ticket({ type: "BUG" }),
    });

    expect(result.addedTagIds).toEqual(["t-bug"]);
    expect(db.ticketTag.createMany).toHaveBeenCalledWith({
      data: [{ ticketId: "tk-1", tagId: "t-bug" }],
      skipDuplicates: true,
    });
  });

  it("never removes a label: no delete and no replace, whatever the ticket carries", async () => {
    db.ticketLabelRule.findMany.mockResolvedValue(CLEAR_RULES as never);
    // The ticket carries a hand-set label no rule knows about.
    db.ticketTag.findMany.mockResolvedValue([] as never);

    await applyTicketLabelRules(db, {
      ticketId: "tk-1",
      workspaceId: WS,
      ticket: ticket({ prUrl: "https://github.com/CLEAR-Initiative/clear-api/pull/1" }),
    });

    expect(db.ticketTag.deleteMany).not.toHaveBeenCalled();
    expect(db.ticketTag.delete).not.toHaveBeenCalled();
    expect(db.ticket.update).not.toHaveBeenCalled();
    expect(db.ticketTag.createMany).toHaveBeenCalledTimes(1);
  });

  it("scopes the rule query to the workspace, active tags and in-workspace or global tags", async () => {
    db.ticketLabelRule.findMany.mockResolvedValue([] as never);

    await applyTicketLabelRules(db, {
      ticketId: "tk-1",
      workspaceId: WS,
      ticket: ticket(),
      kinds: new Set(["TYPE"]),
    });

    expect(db.ticketLabelRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: WS,
          kind: { in: ["TYPE"] },
          tag: { archivedAt: null, OR: [{ workspaceId: WS }, { workspaceId: null }] },
        },
      }),
    );
    expect(db.ticketTag.createMany).not.toHaveBeenCalled();
  });

  it("does nothing on an update that changed no rule field", async () => {
    const result = await applyTicketLabelRules(db, {
      ticketId: "tk-1",
      workspaceId: WS,
      ticket: ticket(),
      kinds: new Set(),
    });
    expect(result.addedTagIds).toEqual([]);
    expect(db.ticketLabelRule.findMany).not.toHaveBeenCalled();
  });

  it("writes nothing when the ticket already has every matching tag", async () => {
    db.ticketLabelRule.findMany.mockResolvedValue(CLEAR_RULES as never);
    db.ticketTag.findMany.mockResolvedValue([{ tagId: "t-clear" }] as never);

    const result = await applyTicketLabelRules(db, { ticketId: "tk-1", workspaceId: WS, ticket: ticket() });

    expect(result.addedTagIds).toEqual([]);
    expect(db.ticketTag.createMany).not.toHaveBeenCalled();
  });

  it("never throws: a failing rule read leaves the save alone", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.ticketLabelRule.findMany.mockRejectedValue(new Error("db down"));

    await expect(
      applyTicketLabelRules(db, { ticketId: "tk-1", workspaceId: WS, ticket: ticket() }),
    ).resolves.toEqual({ addedTagIds: [] });
    spy.mockRestore();
  });
});

describe("ticketLabelWarnings", () => {
  beforeEach(() => mockReset(db));

  it("warns, naming the Pillars, when the workspace has Pillars and the ticket has none", async () => {
    db.tag.findMany.mockResolvedValue([
      { id: "p1", name: "Growth" },
      { id: "p2", name: "Reliability" },
    ] as never);
    db.ticket.count.mockResolvedValue(0);

    const warnings = await ticketLabelWarnings(db, { ticketId: "tk-1", workspaceId: WS });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("no Pillar");
    expect(warnings[0]).toContain("Growth, Reliability");
  });

  it("does not warn when the ticket has a Pillar", async () => {
    db.tag.findMany.mockResolvedValue([{ id: "p1", name: "Growth" }] as never);
    db.ticket.count.mockResolvedValue(1);
    expect(await ticketLabelWarnings(db, { ticketId: "tk-1", workspaceId: WS })).toEqual([]);
  });

  it("counts a Pillar the ticket takes from its epic or its feature", async () => {
    db.tag.findMany.mockResolvedValue([{ id: "p1", name: "Growth" }] as never);
    db.ticket.count.mockResolvedValue(1);

    await ticketLabelWarnings(db, { ticketId: "tk-1", workspaceId: WS });

    const pillar = { some: { tag: { category: "pillar" } } };
    expect(db.ticket.count).toHaveBeenCalledWith({
      where: {
        id: "tk-1",
        OR: [{ tags: pillar }, { epic: { tags: pillar } }, { feature: { tags: pillar } }],
      },
    });
  });

  it("does not warn in a workspace without Pillars", async () => {
    db.tag.findMany.mockResolvedValue([] as never);
    expect(await ticketLabelWarnings(db, { ticketId: "tk-1", workspaceId: WS })).toEqual([]);
    expect(db.ticket.count).not.toHaveBeenCalled();
  });
});

describe("isMissingPillar (UI)", () => {
  const pillar = { category: "pillar", archivedAt: null };
  const label = { category: null };

  it("is true only when the workspace has an active Pillar and the ticket has none", () => {
    expect(isMissingPillar([pillar, label], [label])).toBe(true);
    expect(isMissingPillar([pillar], [pillar])).toBe(false);
    expect(isMissingPillar([label], [])).toBe(false);
    expect(isMissingPillar([{ category: "pillar", archivedAt: "2026-01-01" }], [])).toBe(false);
  });
});
