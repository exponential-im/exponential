/** The usage record of a chat turn on the owner's own device (ADR-0091 §5). Mocked Prisma. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import { recordLocalChatTurnUsage } from "../localChatUsage";

const METER = { BILLING_MODE: "meter" };
const TURN = { interactionId: "row_1", userId: "user_1" };

const db: DeepMockProxy<PrismaClient> = mockDeep<PrismaClient>();

beforeEach(() => {
  mockReset(db);
  db.$transaction.mockResolvedValue([] as never);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("recordLocalChatTurnUsage", () => {
  it("uses the person's Personal workspace for a chat with none", async () => {
    db.workspace.findFirst.mockResolvedValue({ id: "ws_personal" } as never);

    expect(await recordLocalChatTurnUsage(db, TURN, { env: METER })).toBe(true);
    expect(db.usageEvent.create.mock.calls[0]?.[0].data).toMatchObject({
      workspaceId: "ws_personal",
      modelId: null,
      costMicros: 0,
      onOwnKey: true,
    });
  });

  it("writes nothing, and reads nothing, where nothing is metered", async () => {
    expect(await recordLocalChatTurnUsage(db, TURN, { env: {} })).toBe(false);
    expect(db.workspace.findFirst).not.toHaveBeenCalled();
    expect(db.usageEvent.create).not.toHaveBeenCalled();
  });

  it("does not fail the turn when the ledger cannot be written", async () => {
    db.$transaction.mockRejectedValue(new Error("no database"));

    expect(await recordLocalChatTurnUsage(db, { ...TURN, workspaceId: "ws_1" }, { env: METER })).toBe(false);
  });
});
