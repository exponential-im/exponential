/**
 * Unit tests for `hideUnreadableDecisionChain`: a decision's supersede chain
 * (`supersededBy`, `supersedes`) carries the linked decisions' statements,
 * and the two ends of a chain can sit behind different audiences (a
 * restricted meeting, ADR-0092). Mocked Prisma, no DB.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import {
  buildDecisionAccessWhere,
  hideUnreadableDecisionChain,
} from "../resolvers/decisionResolver";

const USER = "user-1";
const WORKSPACE = "ws-1";
const dbMock: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

const link = (id: string) => ({ id, number: 1, statement: `Statement of ${id}` });

describe("hideUnreadableDecisionChain", () => {
  beforeEach(() => {
    mockReset(dbMock);
  });

  it("nulls an unreadable successor and drops unreadable predecessors, keeping the rest", async () => {
    dbMock.decision.findMany.mockResolvedValue([{ id: "open-1" }, { id: "open-2" }] as never);
    const rows = [
      { id: "a", supersededBy: link("secret-1"), supersedes: [link("open-1"), link("secret-2")] },
      { id: "b", supersededBy: link("open-2"), supersedes: [] },
      { id: "c", supersededBy: null, supersedes: [link("open-1")] },
    ];

    const result = await hideUnreadableDecisionChain(dbMock, USER, WORKSPACE, rows);

    expect(result[0]).toEqual({ id: "a", supersededBy: null, supersedes: [link("open-1")] });
    // Rows with nothing to hide come back untouched.
    expect(result[1]).toBe(rows[1]);
    expect(result[2]).toBe(rows[2]);
  });

  it("asks once for the whole list, through the decision resolver's clause", async () => {
    dbMock.decision.findMany.mockResolvedValue([] as never);

    await hideUnreadableDecisionChain(dbMock, USER, WORKSPACE, [
      { supersededBy: link("x"), supersedes: [link("y")] },
      { supersededBy: link("x") },
    ]);

    expect(dbMock.decision.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.decision.findMany.mock.calls[0]?.[0]).toEqual({
      where: {
        AND: [{ id: { in: ["x", "y"] } }, buildDecisionAccessWhere(USER, WORKSPACE)],
      },
      select: { id: true },
    });
  });

  it("handles rows that carry only one end of the chain (the meeting list)", async () => {
    dbMock.decision.findMany.mockResolvedValue([] as never);
    const result = await hideUnreadableDecisionChain(dbMock, USER, WORKSPACE, [
      { id: "draft", supersededBy: link("secret") },
    ]);
    expect(result).toEqual([{ id: "draft", supersededBy: null }]);
  });

  it("skips the query when no row has a chain", async () => {
    const rows = [{ id: "a", supersededBy: null, supersedes: [] }, { id: "b" }];
    expect(await hideUnreadableDecisionChain(dbMock, USER, WORKSPACE, rows)).toBe(rows);
    expect(dbMock.decision.findMany).not.toHaveBeenCalled();
  });
});
