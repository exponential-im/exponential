/**
 * The decision_draft notification category (ADR-0070): an agent logged a
 * meeting-less draft Decision. It goes to the agent's owner, only while that
 * person can confirm the draft, and links to the draft by id.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";
import { filterRecipientsByAccess } from "../access";
import { buildContent, decisionDraftDedupePrefix } from "../content";
import { NOTIFICATION_CATEGORIES, CATEGORY_LIST, DEFAULT_MATRIX } from "../constants";
import { resolveRecipients } from "../recipients";
import { settleDraftDecisionNotification } from "~/server/services/decisions/draftDecisionNotification";

const db = mockDeep<PrismaClient>();

function input() {
  return {
    category: NOTIFICATION_CATEGORIES.DECISION_DRAFT,
    actorUserId: "shadow-robo",
    subject: { decisionId: "dec-1" },
    db,
  };
}

/** A meeting-less, project-less draft that the agent Robo (owned by james) logged in ws-1. */
function withDraft(overrides: Record<string, unknown> = {}) {
  db.decision.findUnique.mockResolvedValue({
    id: "dec-1",
    number: 118,
    title: null,
    statement: "Does a decision with no owner stay off the list?",
    status: "OPEN",
    reviewState: "DRAFT",
    workspaceId: "ws-1",
    projectId: null,
    transcriptionSessionId: null,
    createdBy: { name: "Robo", externalAgentShadow: { ownerId: "james" } },
    workspace: { id: "ws-1", slug: "acme", name: "Acme" },
    ...overrides,
  } as never);
}

describe("decision_draft notifications", () => {
  beforeEach(() => {
    mockReset(db);
  });

  it("is registered: in the category list, in-app only by default", () => {
    expect(CATEGORY_LIST).toContain("decision_draft");
    expect(DEFAULT_MATRIX.decision_draft).toEqual({
      push: true,
      email: false,
      matrix: false,
      whatsapp: false,
      zulip: false,
    });
  });

  describe("recipients", () => {
    it("the owner of the agent that logged the draft", async () => {
      withDraft();

      expect(await resolveRecipients(input())).toEqual(["james"]);
    });

    it("nobody when a person logged it (Zoe acting for them): they asked for it", async () => {
      withDraft({ createdBy: { name: "James", externalAgentShadow: null } });

      expect(await resolveRecipients(input())).toEqual([]);
    });

    it("nobody for a meeting's draft: those are announced per meeting", async () => {
      withDraft({ transcriptionSessionId: "meeting-1" });

      expect(await resolveRecipients(input())).toEqual([]);
    });

    it.each(["CONFIRMED", "REJECTED"])("nobody once the draft is %s", async (reviewState) => {
      withDraft({ reviewState });

      expect(await resolveRecipients(input())).toEqual([]);
    });

    it("nobody when the draft no longer exists", async () => {
      db.decision.findUnique.mockResolvedValue(null);

      expect(await resolveRecipients(input())).toEqual([]);
    });
  });

  describe("access gate", () => {
    it("keeps an owner who can edit, so can confirm", async () => {
      withDraft();
      db.workspaceUser.findUnique.mockResolvedValue({ role: "member", workspaceId: "ws-1" } as never);

      expect(await filterRecipientsByAccess(input(), ["james"])).toEqual(["james"]);
    });

    it("drops an owner who is now a viewer: they can read the draft but not confirm it", async () => {
      withDraft();
      db.workspaceUser.findUnique.mockResolvedValue({ role: "viewer", workspaceId: "ws-1" } as never);

      expect(await filterRecipientsByAccess(input(), ["james"])).toEqual([]);
    });

    it("drops everyone once the draft is confirmed", async () => {
      withDraft({ reviewState: "CONFIRMED" });
      db.workspaceUser.findUnique.mockResolvedValue({ role: "owner", workspaceId: "ws-1" } as never);

      expect(await filterRecipientsByAccess(input(), ["james"])).toEqual([]);
    });
  });

  describe("content", () => {
    it("an open question: who logged it, its label and text, and a link by id", async () => {
      withDraft();

      expect(await buildContent(input(), "james")).toEqual({
        category: "decision_draft",
        title: "Robo logged a draft open question for you to review",
        message: "D-0118 Does a decision with no owner stay off the list?",
        // By id: the label does not resolve until the draft is confirmed.
        deeplink: "/w/acme/decisions/d/dec-1",
        metadata: {
          decisionId: "dec-1",
          decisionLabel: "D-0118",
          workspaceId: "ws-1",
          workspaceSlug: "acme",
          workspaceName: "Acme",
        },
        workspaceId: "ws-1",
        dedupeKey: "decision_draft:dec-1:james",
      });
    });

    it("any other status is a draft decision, and the title is used when there is one", async () => {
      withDraft({ status: "ACCEPTED", title: "Use Redis for the queue" });

      const content = await buildContent(input(), "james");

      expect(content?.title).toBe("Robo logged a draft decision for you to review");
      expect(content?.message).toBe("D-0118 Use Redis for the queue");
    });

    it("nothing once the draft is settled", async () => {
      withDraft({ reviewState: "CONFIRMED" });

      expect(await buildContent(input(), "james")).toBeNull();
    });
  });

  it("settling a draft marks its unread notifications read, for every recipient", async () => {
    await settleDraftDecisionNotification(db, "dec-1");

    expect(db.notification.updateMany).toHaveBeenCalledWith({
      where: {
        category: "decision_draft",
        dedupeKey: { startsWith: decisionDraftDedupePrefix("dec-1") },
        readAt: null,
      },
      data: { readAt: expect.any(Date) as Date },
    });
  });
});
