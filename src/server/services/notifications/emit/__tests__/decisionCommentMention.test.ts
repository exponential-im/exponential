/**
 * Decision comment mentions (ticket 1051) go through the unified pipeline:
 * `emitDecisionCommentMention` -> `emitNotification` writes a Notification
 * row deep-linked to the decision, and recipients are gated by view access to
 * the decision on top of workspace membership, so a mention never carries the
 * title of a decision from a private meeting or a restricted project to
 * someone who cannot open it. A decision that is not confirmed notifies nobody.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import { emitDecisionCommentMention } from "~/server/services/notifications/emit/mentionAdapters";
import { NotificationServiceFactory } from "~/server/services/notifications/NotificationServiceFactory";
import { sendPushToUser } from "~/server/services/notifications/WebPushService";
import { sendMentionNotificationEmail } from "~/server/services/EmailService";

const { viewers } = vi.hoisted(() => ({ viewers: new Set<string>() }));
vi.mock("~/server/services/access/resolvers/decisionResolver", () => ({
  // The access info just carries the user id; `canView` reads it against the
  // test's viewer set, standing in for meeting and project visibility.
  getDecisionAccess: vi.fn((_db: unknown, userId: string) => Promise.resolve({ userId })),
  canViewDecision: vi.fn((access: { userId: string }) => viewers.has(access.userId)),
}));
vi.mock("~/server/services/access/AccessControlService", () => ({
  AccessControlService: class {
    canAccess = vi.fn().mockResolvedValue({ allowed: true });
  },
}));
vi.mock("~/server/services/notifications/NotificationServiceFactory", () => ({
  NotificationServiceFactory: { createService: vi.fn() },
}));
vi.mock("~/server/services/notifications/EmailNotificationService", () => ({
  shouldSendEmailNotification: vi.fn().mockResolvedValue(true),
}));
vi.mock("~/server/services/notifications/WebPushService", () => ({
  sendPushToUser: vi.fn(),
}));
vi.mock("~/server/services/EmailService", () => ({
  sendMentionNotificationEmail: vi.fn(),
}));

const db = mockDeep<PrismaClient>();
const sendNotificationSpy = vi.fn().mockResolvedValue({ success: true });

const DECISION = {
  id: "d1",
  number: 74,
  title: "Text place beats Dataminr location",
  statement: "Use the text place over the Dataminr location",
  workspaceId: "ws1",
  projectId: "proj-restricted",
  reviewState: "CONFIRMED",
  transcriptionSession: null,
  workspace: { id: "ws1", slug: "acme", name: "Acme" },
};

function mention(overrides: Partial<Parameters<typeof emitDecisionCommentMention>[1]> = {}) {
  return emitDecisionCommentMention(db, {
    decisionId: "d1",
    commentId: "c1",
    commentContent: "hey @[Member One](member1)",
    commentAuthorId: "author1",
    ...overrides,
  });
}

beforeEach(() => {
  mockReset(db);
  vi.clearAllMocks();
  viewers.clear();
  sendNotificationSpy.mockResolvedValue({ success: true });
  vi.mocked(NotificationServiceFactory.createService).mockImplementation(
    (type: string) =>
      Promise.resolve({
        name: type,
        type,
        sendNotification: sendNotificationSpy,
        validateConfig: vi.fn(),
        testConnection: vi.fn(),
      } as never),
  );
  db.decision.findUnique.mockResolvedValue(DECISION as never);
  db.user.findUnique.mockResolvedValue({ name: "Author", email: "a@acme.test" } as never);
  db.notification.findUnique.mockResolvedValue(null as never);
  db.notification.create.mockResolvedValue({ id: "n1", scheduledFor: null } as never);
  db.notificationDelivery.create.mockResolvedValue({ id: "d1" } as never);
  db.notificationDelivery.update.mockResolvedValue({ id: "d1" } as never);
  db.notificationChannelPreference.findMany.mockResolvedValue([
    { channel: "push", enabled: true },
    { channel: "email", enabled: true },
  ] as never);
});

describe("emitDecisionCommentMention", () => {
  it("writes a Notification row for a mentioned member who can view the decision, deep-linked by label", async () => {
    viewers.add("member1");
    db.user.findMany.mockResolvedValue([{ id: "member1" }] as never);

    await mention();

    expect(db.notification.create).toHaveBeenCalledTimes(1);
    expect(db.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: "member1",
          category: "mention",
          title: "Author mentioned you in Text place beats Dataminr location",
          deeplink: "/w/acme/decisions/d/D-0074",
          dedupeKey: "mention:c1:member1",
        }),
      }),
    );
  });

  it("notifies no member who can't view the decision", async () => {
    // member2 is in the workspace but not in the decision's restricted project.
    viewers.add("member1");
    db.user.findMany.mockResolvedValue([{ id: "member1" }, { id: "member2" }] as never);

    await mention({ commentContent: "@[Member One](member1) @[Member Two](member2)" });

    expect(db.notification.create).toHaveBeenCalledTimes(1);
    expect(db.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ userId: "member1" }) }),
    );
  });

  it("notifies nobody about a decision that is still a draft", async () => {
    viewers.add("member1");
    db.decision.findUnique.mockResolvedValue({ ...DECISION, reviewState: "DRAFT" } as never);
    db.user.findMany.mockResolvedValue([{ id: "member1" }] as never);

    await mention();

    expect(db.notification.create).not.toHaveBeenCalled();
  });

  it("does not ping again someone the comment already mentioned before the edit", async () => {
    viewers.add("member1");
    db.user.findMany.mockResolvedValue([{ id: "member1" }] as never);

    await mention({
      commentContent: "hey @[Member One](member1), one more thing",
      previousContent: "hey @[Member One](member1)",
    });

    expect(db.notification.create).not.toHaveBeenCalled();
  });
});
