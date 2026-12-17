/**
 * A DRI change or a workspace move turns the project driver off and cancels
 * its open questions; a DRI change tells the new DRI.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

const emitAfterResponse = vi.fn();
vi.mock("~/server/services/notifications/emit/emitAfterResponse", () => ({
  emitAfterResponse: (...args: unknown[]) => emitAfterResponse(...args),
}));
vi.mock("~/server/services/notifications/emit/emitNotification", () => ({
  emitNotification: vi.fn(),
}));

import { notifyDriChanged, turnDriverOff } from "../onDriChange";

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

beforeEach(() => {
  mockReset(db);
  emitAfterResponse.mockReset();
  db.driverQuestion.updateMany.mockResolvedValue({ count: 0 });
  db.$queryRaw.mockResolvedValue([]);
});

describe("turnDriverOff", () => {
  it("turns an enabled driver off under the project lock and cancels open questions", async () => {
    db.projectDriver.updateMany.mockResolvedValue({ count: 1 });
    await expect(turnDriverOff(db, "p1", "dri_changed")).resolves.toBe(true);
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith({
      where: { projectId: "p1", enabled: true },
      data: { enabled: false, pausedReason: "dri_changed" },
    });
    expect(db.driverQuestion.updateMany).toHaveBeenCalledWith({
      where: { projectId: "p1", status: { in: ["OPEN", "PARK_PROPOSED"] } },
      data: { status: "CANCELLED" },
    });
  });

  it("records a workspace move as not eligible", async () => {
    db.projectDriver.updateMany.mockResolvedValue({ count: 1 });
    await turnDriverOff(db, "p1", "not_eligible");
    expect(db.projectDriver.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { enabled: false, pausedReason: "not_eligible" } }),
    );
  });

  it("does nothing more when no driver is on", async () => {
    db.projectDriver.updateMany.mockResolvedValue({ count: 0 });
    await expect(turnDriverOff(db, "p1", "dri_changed")).resolves.toBe(false);
    expect(db.driverQuestion.updateMany).not.toHaveBeenCalled();
  });
});

describe("notifyDriChanged", () => {
  it("tells the new DRI", () => {
    notifyDriChanged(db, { projectId: "p1", previousDriId: "old", newDriId: "new" });
    expect(emitAfterResponse).toHaveBeenCalledTimes(1);
  });

  it("tells nobody when the DRI was removed", () => {
    notifyDriChanged(db, { projectId: "p1", previousDriId: "old", newDriId: null });
    expect(emitAfterResponse).not.toHaveBeenCalled();
  });
});
