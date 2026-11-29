/**
 * Unit tests for managing ticket label rules (#1007). Mocked Prisma and
 * access checks: these cover validation and normalisation.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

vi.mock("~/server/services/access", () => ({
  assertWorkspaceMembership: vi.fn(),
  assertWorkspaceRole: vi.fn(),
}));

import { assertWorkspaceRole } from "~/server/services/access";
import { createTicketLabelRule, deleteTicketLabelRule } from "../ticketLabelRuleAdmin";

const WS = "ws-1";
const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const roleMock = vi.mocked(assertWorkspaceRole);

beforeEach(() => {
  mockReset(db);
  vi.clearAllMocks();
  db.ticketLabelRule.upsert.mockImplementation(((args: { create: unknown }) =>
    Promise.resolve(args.create)) as never);
});

describe("createTicketLabelRule", () => {
  it("is for owners and admins only", async () => {
    roleMock.mockRejectedValueOnce(new TRPCError({ code: "FORBIDDEN" }));
    await expect(
      createTicketLabelRule({ db, userId: "u", workspaceId: WS, kind: "TYPE", match: "BUG", tagId: "t" }),
    ).rejects.toThrow(TRPCError);
    expect(roleMock).toHaveBeenCalledWith(db, "u", WS, ["owner", "admin"]);
    expect(db.ticketLabelRule.upsert).not.toHaveBeenCalled();
  });

  it("stores a repo URL as lowercase owner/name", async () => {
    db.tag.findUnique.mockResolvedValue({ workspaceId: WS } as never);
    await createTicketLabelRule({
      db,
      userId: "u",
      workspaceId: WS,
      kind: "REPO",
      match: "https://github.com/CLEAR-Initiative/clear-api/pull/3",
      tagId: "t-api",
    });
    expect(db.ticketLabelRule.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { workspaceId: WS, kind: "REPO", match: "clear-initiative/clear-api", tagId: "t-api" },
      }),
    );
  });

  it("accepts a global tag", async () => {
    db.tag.findUnique.mockResolvedValue({ workspaceId: null } as never);
    await createTicketLabelRule({ db, userId: "u", workspaceId: WS, kind: "TYPE", match: "bug", tagId: "t-bug" });
    expect(db.ticketLabelRule.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ match: "BUG" }) }),
    );
  });

  it("rejects a tag from another workspace", async () => {
    db.tag.findUnique.mockResolvedValue({ workspaceId: "ws-other" } as never);
    await expect(
      createTicketLabelRule({ db, userId: "u", workspaceId: WS, kind: "TYPE", match: "BUG", tagId: "t" }),
    ).rejects.toThrow("The label must belong to this workspace");
  });

  it("rejects an unknown ticket type", async () => {
    db.tag.findUnique.mockResolvedValue({ workspaceId: WS } as never);
    await expect(
      createTicketLabelRule({ db, userId: "u", workspaceId: WS, kind: "TYPE", match: "EPIC", tagId: "t" }),
    ).rejects.toThrow("Unknown ticket type");
  });

  it("rejects an epic or product outside the workspace", async () => {
    db.tag.findUnique.mockResolvedValue({ workspaceId: WS } as never);
    db.epic.findFirst.mockResolvedValue(null);
    db.product.findFirst.mockResolvedValue(null);
    await expect(
      createTicketLabelRule({ db, userId: "u", workspaceId: WS, kind: "EPIC", match: "e-x", tagId: "t" }),
    ).rejects.toThrow("Epic not found");
    await expect(
      createTicketLabelRule({ db, userId: "u", workspaceId: WS, kind: "PRODUCT", match: "p-x", tagId: "t" }),
    ).rejects.toThrow("Product not found");
    expect(db.epic.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "e-x", workspaceId: WS } }),
    );
  });

  it("rejects a repo that is not owner/name", async () => {
    await expect(
      createTicketLabelRule({ db, userId: "u", workspaceId: WS, kind: "REPO", match: "clear-api", tagId: "t" }),
    ).rejects.toThrow("owner/name");
  });
});

describe("deleteTicketLabelRule", () => {
  it("checks the admin role on the rule's own workspace", async () => {
    db.ticketLabelRule.findUnique.mockResolvedValue({ workspaceId: WS } as never);
    await deleteTicketLabelRule({ db, userId: "u", ruleId: "r1" });
    expect(roleMock).toHaveBeenCalledWith(db, "u", WS, ["owner", "admin"]);
    expect(db.ticketLabelRule.delete).toHaveBeenCalledWith({ where: { id: "r1" } });
  });
});
