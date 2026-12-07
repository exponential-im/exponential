/**
 * The approval reminder (ADR-0090): one reminder per response window, none
 * before the window has passed, and a new one after an approval is cleared
 * and asked again. Modelled on notifications/emit/__tests__/dueDateReminders.test.ts.
 * Mocked Prisma, no real DB.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import {
  APPROVAL_RESPONSE_WINDOW_WORKING_DAYS,
  generateApprovalReminders,
} from "~/server/services/decisions/decisionApprovals";
import { emitNotification } from "~/server/services/notifications/emit/emitNotification";
import { reportHandledErrorServer } from "~/server/utils/reportHandledErrorServer";

vi.mock("~/server/services/notifications/emit/emitNotification", () => ({
  emitNotification: vi.fn().mockResolvedValue([]),
}));
vi.mock("~/server/utils/reportHandledErrorServer", () => ({ reportHandledErrorServer: vi.fn() }));

const db = mockDeep<PrismaClient>();

/** Thursday 2026-12-03, 12:00 UTC. */
const NOW = new Date("2026-12-03T12:00:00.000Z");
/** Asked on Tuesday at 09:00: two working days end on Thursday at 09:00. */
const ASKED_TUESDAY = new Date("2026-12-01T09:00:00.000Z");

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "appr-1",
    decisionId: "dec-1",
    userId: "pat",
    positionId: null,
    label: "Pat Reviewer",
    state: "PENDING",
    respondedAt: null,
    comment: null,
    requestedAt: ASKED_TUESDAY,
    addedById: "adder",
    respondedBy: null,
    position: null,
    decision: {
      id: "dec-1",
      workspaceId: "ws-1",
      ownerId: "owner",
      createdById: "creator",
      createdBy: { isAgent: false },
    },
    ...overrides,
  };
}

/** Everyone asked about is still a member of the workspace. */
function withMembers(userIds: string[]) {
  db.workspaceUser.findMany.mockResolvedValue(userIds.map((userId) => ({ userId })) as never);
  db.teamUser.findMany.mockResolvedValue([] as never);
}

const emitted = () =>
  vi.mocked(emitNotification).mock.calls.map((call) => {
    const input = call[0] as { category: string; actorUserId: string | null; subject: Record<string, unknown> };
    expect(input.category).toBe("decision_approval");
    expect(input.actorUserId).toBeNull();
    return input.subject;
  });

beforeEach(() => {
  mockReset(db);
  vi.clearAllMocks();
  withMembers(["pat"]);
  db.decisionApprover.updateMany.mockResolvedValue({ count: 1 } as never);
});

describe("generateApprovalReminders", () => {
  it("the window is two working days (OD-3, provisional)", () => {
    expect(APPROVAL_RESPONSE_WINDOW_WORKING_DAYS).toBe(2);
  });

  it("reads only pending, un-reminded rows on confirmed, proposed decisions that could be due", async () => {
    db.decisionApprover.findMany.mockResolvedValue([] as never);

    await generateApprovalReminders(db, NOW);

    const { where } = db.decisionApprover.findMany.mock.calls[0]![0] as { where: Record<string, unknown> };
    expect(where).toEqual({
      state: "PENDING",
      remindedAt: null,
      requestedAt: { lte: new Date("2026-12-01T12:00:00.000Z") },
      decision: { reviewState: "CONFIRMED", status: "PROPOSED" },
    });
  });

  it("after the window: reminds the approver, tells the owner it is overdue, and stamps the row", async () => {
    db.decisionApprover.findMany.mockResolvedValue([row()] as never);

    const result = await generateApprovalReminders(db, NOW);

    expect(result).toEqual({ reminded: 1 });
    expect(emitted()).toEqual([
      {
        decisionId: "dec-1",
        approverId: "appr-1",
        approverLabel: "Pat Reviewer",
        eventKey: String(ASKED_TUESDAY.getTime()),
        kind: "reminder",
        recipientUserIds: ["pat"],
      },
      {
        decisionId: "dec-1",
        approverId: "appr-1",
        approverLabel: "Pat Reviewer",
        eventKey: String(ASKED_TUESDAY.getTime()),
        kind: "overdue",
        recipientUserIds: ["owner"],
      },
    ]);
    // Stamped for this window only: a row asked again meanwhile is left alone.
    expect(db.decisionApprover.updateMany).toHaveBeenCalledWith({
      where: { id: "appr-1", remindedAt: null, requestedAt: ASKED_TUESDAY },
      data: { remindedAt: NOW },
    });
  });

  it("none before the window has passed, even when two calendar days have", async () => {
    // Asked on Friday at 09:00. By Sunday noon two calendar days have gone
    // and no working day has: the window ends on Tuesday at 09:00.
    const askedFriday = new Date("2026-12-04T09:00:00.000Z");
    db.decisionApprover.findMany.mockResolvedValue([row({ requestedAt: askedFriday })] as never);

    for (const tooEarly of ["2026-12-06T12:00:00.000Z", "2026-12-07T23:00:00.000Z", "2026-12-08T08:59:00.000Z"]) {
      expect(await generateApprovalReminders(db, new Date(tooEarly))).toEqual({ reminded: 0 });
    }
    expect(emitNotification).not.toHaveBeenCalled();
    expect(db.decisionApprover.updateMany).not.toHaveBeenCalled();

    expect(await generateApprovalReminders(db, new Date("2026-12-08T09:00:00.000Z"))).toEqual({ reminded: 1 });
  });

  it("one reminder per window: a stamped row is not read again", async () => {
    // The stamp is what the WHERE excludes on the next tick.
    db.decisionApprover.findMany.mockResolvedValueOnce([row()] as never).mockResolvedValueOnce([] as never);

    await generateApprovalReminders(db, NOW);
    const second = await generateApprovalReminders(db, new Date(NOW.getTime() + 2 * 60_000));

    expect(second).toEqual({ reminded: 0 });
    expect(emitNotification).toHaveBeenCalledTimes(2);
    expect(db.decisionApprover.findMany.mock.calls[1]![0]).toMatchObject({ where: { remindedAt: null } });
  });

  it("a new one after an approval is cleared: the new window has its own key", async () => {
    // Cleared on Thursday at 14:00: asked again, and not yet reminded.
    const askedAgain = new Date("2026-12-03T14:00:00.000Z");
    db.decisionApprover.findMany
      .mockResolvedValueOnce([row()] as never)
      .mockResolvedValueOnce([row({ requestedAt: askedAgain })] as never);

    await generateApprovalReminders(db, NOW);
    // The new window ends on Monday at 14:00.
    await generateApprovalReminders(db, new Date("2026-12-07T14:00:00.000Z"));

    const reminders = emitted().filter((subject) => subject.kind === "reminder");
    expect(reminders.map((subject) => subject.eventKey)).toEqual([
      String(ASKED_TUESDAY.getTime()),
      String(askedAgain.getTime()),
    ]);
  });

  it("a Position row reminds every person who holds it", async () => {
    withMembers([]);
    db.decisionApprover.findMany.mockResolvedValue([
      row({
        userId: null,
        positionId: "pos-1",
        label: "Project Lead",
        position: {
          id: "pos-1",
          holders: [
            { workspaceUser: { userId: "ana", user: { isAgent: false } } },
            { workspaceUser: { userId: "shadow-aria", user: { isAgent: true } } },
            { workspaceUser: { userId: "ben", user: { isAgent: false } } },
          ],
        },
      }),
    ] as never);

    await generateApprovalReminders(db, NOW);

    expect(emitted()[0]).toMatchObject({ kind: "reminder", recipientUserIds: ["ana", "ben"] });
  });

  it("a blocked row has nobody to remind, so only the owner is told", async () => {
    withMembers([]);
    db.decisionApprover.findMany.mockResolvedValue([row()] as never);

    const result = await generateApprovalReminders(db, NOW);

    expect(result).toEqual({ reminded: 1 });
    expect(emitted().map((subject) => [subject.kind, subject.recipientUserIds])).toEqual([["overdue", ["owner"]]]);
    expect(db.decisionApprover.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the person who logged it", { createdBy: { isAgent: false } }, "creator"],
    ["whoever named the approver, when an agent logged it", { createdBy: { isAgent: true } }, "adder"],
  ])("with no owner, the overdue notice goes to %s", async (_who, decision, recipient) => {
    db.decisionApprover.findMany.mockResolvedValue([
      row({ decision: { id: "dec-1", workspaceId: "ws-1", ownerId: null, createdById: "creator", ...decision } }),
    ] as never);
    // The adder is a person.
    db.user.findFirst.mockResolvedValue({ id: "adder" } as never);

    await generateApprovalReminders(db, NOW);

    expect(emitted().find((subject) => subject.kind === "overdue")?.recipientUserIds).toEqual([recipient]);
  });

  describe("no owner, and an agent both logged it and named the approver", () => {
    const agentLogged = () =>
      row({
        decision: { id: "dec-1", workspaceId: "ws-1", ownerId: null, createdById: "agent", createdBy: { isAgent: true } },
      });
    const overdueRecipients = () => emitted().find((subject) => subject.kind === "overdue")?.recipientUserIds;

    /** Membership checks ask by `userId`; the admin fallback asks by `role`. */
    function withMembersAndAdmins(memberIds: string[], adminIds: string[]) {
      db.workspaceUser.findMany.mockImplementation(((args: { where: { role?: unknown } }) =>
        Promise.resolve((args.where.role ? adminIds : memberIds).map((userId) => ({ userId })))) as never);
    }

    beforeEach(() => {
      db.decisionApprover.findMany.mockResolvedValue([agentLogged()] as never);
      // The adder is not a person.
      db.user.findFirst.mockResolvedValue(null);
    });

    it("the overdue notice goes to the people among the deciders", async () => {
      db.decisionDecider.findMany.mockResolvedValue([{ userId: "dana" }, { userId: "eli" }, { userId: "dana" }] as never);

      await generateApprovalReminders(db, NOW);

      expect(db.decisionDecider.findMany).toHaveBeenCalledWith({
        where: { decisionId: "dec-1", userId: { not: null }, user: { isAgent: false } },
        select: { userId: true },
      });
      expect(overdueRecipients()).toEqual(["dana", "eli"]);
      expect(reportHandledErrorServer).not.toHaveBeenCalled();
    });

    it("with no person among the deciders, it goes to the workspace's owners and admins", async () => {
      db.decisionDecider.findMany.mockResolvedValue([] as never);
      withMembersAndAdmins(["pat"], ["admin-1", "owner-1"]);

      await generateApprovalReminders(db, NOW);

      expect(db.workspaceUser.findMany).toHaveBeenCalledWith({
        where: { workspaceId: "ws-1", role: { in: ["owner", "admin"] }, user: { isAgent: false } },
        select: { userId: true },
      });
      expect(overdueRecipients()).toEqual(["admin-1", "owner-1"]);
    });

    it("with nobody at all, nothing is sent to the owner side, it is reported, and the row is still stamped", async () => {
      db.decisionDecider.findMany.mockResolvedValue([] as never);
      withMembersAndAdmins(["pat"], []);

      const result = await generateApprovalReminders(db, NOW);

      expect(result).toEqual({ reminded: 1 });
      expect(emitted().map((subject) => subject.kind)).toEqual(["reminder"]);
      expect(reportHandledErrorServer).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          area: "decisions.approvalOwnerRecipients",
          context: { decisionId: "dec-1", workspaceId: "ws-1" },
        }),
      );
      expect(db.decisionApprover.updateMany).toHaveBeenCalledTimes(1);
    });

    it("two overdue rows on one decision look the fallback up once, and report once", async () => {
      db.decisionApprover.findMany.mockResolvedValue([agentLogged(), { ...agentLogged(), id: "appr-2", userId: "quinn" }] as never);
      db.decisionDecider.findMany.mockResolvedValue([] as never);
      withMembersAndAdmins(["pat", "quinn"], []);

      expect(await generateApprovalReminders(db, NOW)).toEqual({ reminded: 2 });

      expect(db.decisionDecider.findMany).toHaveBeenCalledTimes(1);
      expect(reportHandledErrorServer).toHaveBeenCalledTimes(1);
    });
  });

  it("does nothing, and loads no member, when no row is due", async () => {
    db.decisionApprover.findMany.mockResolvedValue([] as never);

    expect(await generateApprovalReminders(db, NOW)).toEqual({ reminded: 0 });
    expect(db.workspaceUser.findMany).not.toHaveBeenCalled();
    expect(emitNotification).not.toHaveBeenCalled();
  });
});
