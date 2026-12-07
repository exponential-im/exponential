/**
 * The decision_approval notification category (ADR-0090): what each kind
 * says, who it reaches, and what it never does. A recipient who cannot view
 * the Decision is dropped, an agent account is never told, and a Decision
 * that is still a draft notifies nobody.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import { filterRecipientsByAccess } from "../access";
import { buildContent, decisionApprovalDedupeKey } from "../content";
import { NOTIFICATION_CATEGORIES, CATEGORY_LIST, DEFAULT_MATRIX } from "../constants";
import { resolveRecipients } from "../recipients";
import type { DecisionApprovalSubject } from "../types";

const db = mockDeep<PrismaClient>();

const WINDOW = String(new Date("2026-12-01T09:00:00.000Z").getTime());

function input(subject: Partial<DecisionApprovalSubject> = {}) {
  return {
    category: NOTIFICATION_CATEGORIES.DECISION_APPROVAL,
    actorUserId: "james",
    subject: {
      decisionId: "dec-1",
      kind: "requested" as const,
      approverId: "appr-1",
      approverLabel: "Pat Reviewer",
      recipientUserIds: ["pat"],
      eventKey: WINDOW,
      ...subject,
    },
    db,
  };
}

/** A confirmed, meeting-less, project-less decision in workspace ws-1. */
function withDecision(overrides: Record<string, unknown> = {}) {
  db.decision.findUnique.mockResolvedValue({
    number: 7,
    title: null,
    statement: "The classifier may raise an Alert",
    reviewState: "CONFIRMED",
    workspaceId: "ws-1",
    projectId: null,
    transcriptionSession: null,
    workspace: { id: "ws-1", slug: "acme", name: "Acme" },
    ...overrides,
  } as never);
}

describe("decision_approval notifications", () => {
  beforeEach(() => {
    mockReset(db);
    db.user.findUnique.mockResolvedValue({ name: "James", email: "james@example.test" } as never);
  });

  it("is registered: in the category list with push and email on, opt-in channels off", () => {
    expect(CATEGORY_LIST).toContain("decision_approval");
    expect(DEFAULT_MATRIX.decision_approval).toEqual({
      push: true,
      email: true,
      matrix: false,
      whatsapp: false,
      zulip: false,
    });
  });

  describe("recipients", () => {
    it("the people the emitter resolved, once each", async () => {
      db.user.findMany.mockResolvedValue([{ id: "pat" }, { id: "cy" }] as never);

      expect(await resolveRecipients(input({ recipientUserIds: ["pat", "cy", "pat"] }))).toEqual(["pat", "cy"]);
    });

    it("never an agent account, even when a caller names one", async () => {
      db.user.findMany.mockResolvedValue([{ id: "pat" }] as never);

      expect(await resolveRecipients(input({ recipientUserIds: ["pat", "shadow-aria"] }))).toEqual(["pat"]);
      expect(db.user.findMany).toHaveBeenCalledWith({
        where: { id: { in: ["pat", "shadow-aria"] }, isAgent: false },
        select: { id: true },
      });
    });

    it("nobody, without a lookup, when nobody was resolved", async () => {
      expect(await resolveRecipients(input({ recipientUserIds: [] }))).toEqual([]);
      expect(db.user.findMany).not.toHaveBeenCalled();
    });
  });

  describe("access gate", () => {
    it("drops a recipient who can no longer view the decision", async () => {
      withDecision();
      // pat is still a member of the workspace; cy has left.
      db.workspaceUser.findUnique.mockImplementation(((args: {
        where: { userId_workspaceId: { userId: string } };
      }) =>
        Promise.resolve(
          args.where.userId_workspaceId.userId === "pat"
            ? { role: "member", workspaceId: "ws-1" }
            : null,
        )) as never);
      db.teamUser.findFirst.mockResolvedValue(null);

      expect(await filterRecipientsByAccess(input(), ["pat", "cy"])).toEqual(["pat"]);
    });

    it("a workspace viewer named as approver is still told: view access is what counts", async () => {
      withDecision();
      db.workspaceUser.findUnique.mockResolvedValue({ role: "viewer", workspaceId: "ws-1" } as never);

      expect(await filterRecipientsByAccess(input(), ["pat"])).toEqual(["pat"]);
    });

    it.each(["DRAFT", "REJECTED"])("a %s decision notifies nobody, whoever could open it", async (reviewState) => {
      withDecision({ reviewState });
      db.workspaceUser.findUnique.mockResolvedValue({ role: "owner", workspaceId: "ws-1" } as never);

      expect(await filterRecipientsByAccess(input(), ["pat"])).toEqual([]);
    });

    it("a decision that no longer exists notifies nobody", async () => {
      db.decision.findUnique.mockResolvedValue(null);

      expect(await filterRecipientsByAccess(input(), ["pat"])).toEqual([]);
    });
  });

  describe("content", () => {
    it("requested: who asked, the decision, a link to it, keyed by the row and its response window", async () => {
      withDecision();

      expect(await buildContent(input(), "pat")).toEqual({
        category: "decision_approval",
        title: "James asked for your approval",
        message: "D-0007 The classifier may raise an Alert",
        deeplink: "/w/acme/decisions/d/D-0007",
        metadata: {
          decisionId: "dec-1",
          decisionLabel: "D-0007",
          kind: "requested",
          approverId: "appr-1",
          approverLabel: "Pat Reviewer",
          workspaceId: "ws-1",
          workspaceSlug: "acme",
          workspaceName: "Acme",
        },
        workspaceId: "ws-1",
        dedupeKey: `decision_approval:requested:appr-1:${WINDOW}`,
      });
    });

    it("uses the decision's title when it has one", async () => {
      withDecision({ title: "Classifier raises Alerts" });

      expect((await buildContent(input(), "pat"))?.message).toBe("D-0007 Classifier raises Alerts");
    });

    it.each([
      ["reminder", "Your approval is still needed", "D-0007 The classifier may raise an Alert"],
      [
        "overdue",
        "Pat Reviewer has not answered yet",
        "D-0007 The classifier may raise an Alert is still waiting on their approval.",
      ],
      [
        "cleared",
        "D-0007 changed after you answered",
        "Its statement was edited, so your answer was cleared: The classifier may raise an Alert",
      ],
      ["removed", "James removed Pat Reviewer as a required approver", "D-0007 The classifier may raise an Alert"],
    ] as const)("%s reads as its own sentence", async (kind, title, message) => {
      withDecision();

      const content = await buildContent(input({ kind }), "pat");
      expect(content).toMatchObject({ title, message, deeplink: "/w/acme/decisions/d/D-0007" });
      expect(content?.dedupeKey).toBe(`decision_approval:${kind}:appr-1:${WINDOW}`);
    });

    it("declined carries the approver's reason to the owner", async () => {
      withDecision();

      const content = await buildContent(
        input({ kind: "declined", comment: "  No human review step.  ", recipientUserIds: ["owner"] }),
        "owner",
      );
      expect(content).toMatchObject({ title: "James declined D-0007", message: "No human review step." });
    });

    it("a system emit (the reminder cron) names nobody as the asker", async () => {
      withDecision();

      const content = await buildContent({ ...input({ kind: "reminder" }), actorUserId: null }, "pat");
      expect(content?.title).toBe("Your approval is still needed");
      expect(db.user.findUnique).not.toHaveBeenCalled();
    });

    it.each(["DRAFT", "REJECTED"])("renders nothing for a %s decision", async (reviewState) => {
      withDecision({ reviewState });

      expect(await buildContent(input(), "pat")).toBeNull();
    });

    it("renders nothing when the decision is gone", async () => {
      db.decision.findUnique.mockResolvedValue(null);

      expect(await buildContent(input(), "pat")).toBeNull();
    });
  });

  describe("dedupe key", () => {
    it("is the same for a replay of the same event", () => {
      const subject = { kind: "requested", approverId: "appr-1", eventKey: WINDOW };
      expect(decisionApprovalDedupeKey(subject)).toBe(decisionApprovalDedupeKey({ ...subject }));
    });

    it("differs once an approval is cleared and asked again: a new window is a new request", () => {
      const first = decisionApprovalDedupeKey({ kind: "requested", approverId: "appr-1", eventKey: WINDOW });
      const second = decisionApprovalDedupeKey({
        kind: "requested",
        approverId: "appr-1",
        eventKey: String(Number(WINDOW) + 60_000),
      });
      expect(second).not.toBe(first);
    });

    it("keeps a reminder apart from the request it follows, and one approver apart from another", () => {
      const base = { approverId: "appr-1", eventKey: WINDOW };
      expect(decisionApprovalDedupeKey({ ...base, kind: "reminder" })).not.toBe(
        decisionApprovalDedupeKey({ ...base, kind: "requested" }),
      );
      expect(decisionApprovalDedupeKey({ ...base, kind: "requested" })).not.toBe(
        decisionApprovalDedupeKey({ ...base, approverId: "appr-2", kind: "requested" }),
      );
    });
  });
});
