/**
 * The project driver and the Assistant allowance: a refused allowance pauses
 * the desk's drivers and tells the DRI once; an allowed one lifts the pause.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

const emitNotification = vi.fn();
vi.mock("~/server/services/notifications/emit/emitNotification", () => ({
  emitNotification: (...args: unknown[]) => emitNotification(...args) as unknown,
}));
const decideAssistantAccess = vi.fn();
vi.mock("~/server/services/billing/entitlements", () => ({
  getEntitlements: () => Promise.resolve({}),
  decideAssistantAccess: (...args: unknown[]) => decideAssistantAccess(...args) as unknown,
}));

import { checkDriverAllowance } from "../allowance";

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();
const DESK = { userId: "dri", workspaceId: "ws" };

beforeEach(() => {
  mockReset(db);
  emitNotification.mockReset();
});

describe("checkDriverAllowance", () => {
  it("allows the check and lifts an allowance pause", async () => {
    decideAssistantAccess.mockReturnValue({ allow: true });
    db.projectDriver.updateMany.mockResolvedValue({ count: 1 });
    await expect(checkDriverAllowance(db, DESK)).resolves.toBe(true);
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ pausedReason: "allowance" }), data: { pausedReason: null } }),
    );
    expect(decideAssistantAccess).toHaveBeenCalledWith(expect.anything(), "agentRun");
  });

  it("holds the check, pauses the drivers and tells the DRI on the first refusal", async () => {
    decideAssistantAccess.mockReturnValue({ allow: false, reason: "OVER_ALLOWANCE" });
    db.projectDriver.updateMany.mockResolvedValue({ count: 2 });
    await expect(checkDriverAllowance(db, DESK)).resolves.toBe(false);
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ pausedReason: null }), data: { pausedReason: "allowance" } }),
    );
    expect(emitNotification).toHaveBeenCalledWith(
      expect.objectContaining({ subject: expect.objectContaining({ reason: "allowance", recipientUserId: "dri" }) }),
    );
  });

  it("does not tell the DRI again while the drivers stay paused", async () => {
    decideAssistantAccess.mockReturnValue({ allow: false, reason: "OVER_ALLOWANCE" });
    db.projectDriver.updateMany.mockResolvedValue({ count: 0 });
    await checkDriverAllowance(db, DESK);
    expect(emitNotification).not.toHaveBeenCalled();
  });
});
