import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "@prisma/client";

import {
  MAX_EXTRA_EMAILS,
  addUserEmail,
  findUserBySenderEmail,
  hashToken,
  removeUserEmail,
  verifyUserEmail,
  verifyUrlFor,
  type UserEmailDeps,
} from "../userEmailService";

const db = mockDeep<PrismaClient>();
const NOW = new Date("2026-12-02T12:00:00Z");
const sendVerification = vi.fn<UserEmailDeps["sendVerification"]>(async () => undefined);
const allowSend = vi.fn<UserEmailDeps["allowSend"]>(async () => true);
const deps: UserEmailDeps = { sendVerification, allowSend, baseUrl: "https://app.test/", now: () => NOW };

const row = (over: Record<string, unknown> = {}) => ({
  id: "ue1",
  userId: "u1",
  email: "me@work.test",
  verifiedAt: null,
  tokenHash: null,
  tokenExpiresAt: null,
  createdAt: NOW,
  ...over,
});

beforeEach(() => {
  mockReset(db);
  sendVerification.mockClear();
  allowSend.mockReset();
  allowSend.mockResolvedValue(true);
  // The verify transaction runs its callback against the same mock.
  db.$transaction.mockImplementation(((fn: (tx: PrismaClient) => unknown) => fn(db)) as never);
});

describe("addUserEmail", () => {
  it("stores the address lowercased and emails a link carrying a token whose hash is saved", async () => {
    db.user.findUnique.mockResolvedValue({ email: "me@personal.test" } as never);
    db.userEmail.findUnique.mockResolvedValue(null);
    db.userEmail.count.mockResolvedValue(0);
    db.userEmail.create.mockResolvedValue(row() as never);

    await addUserEmail(db, "u1", "  Me@Work.TEST ", deps);

    expect(db.userEmail.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: { userId: "u1", email: "me@work.test" } }),
    );
    const sent = sendVerification.mock.calls[0]![0];
    expect(sent.to).toBe("me@work.test");
    expect(sent.accountEmail).toBe("me@personal.test");
    const token = new URL(sent.verifyUrl).searchParams.get("verify_email")!;
    expect(sent.verifyUrl).toBe(verifyUrlFor("https://app.test", token));
    const update = db.userEmail.update.mock.calls[0]![0];
    expect(update.data).toMatchObject({ tokenHash: hashToken(token) });
    expect((update.data.tokenExpiresAt as Date).getTime()).toBe(NOW.getTime() + 24 * 60 * 60 * 1000);
  });

  it("refuses the account email itself", async () => {
    db.user.findUnique.mockResolvedValue({ email: "Me@Work.test" } as never);
    await expect(addUserEmail(db, "u1", "me@work.test", deps)).rejects.toThrow("already your account email");
    expect(sendVerification).not.toHaveBeenCalled();
  });

  it("refuses more than the limit", async () => {
    db.user.findUnique.mockResolvedValue({ email: "me@personal.test" } as never);
    db.userEmail.findUnique.mockResolvedValue(null);
    db.userEmail.count.mockResolvedValue(MAX_EXTRA_EMAILS);
    await expect(addUserEmail(db, "u1", "new@work.test", deps)).rejects.toThrow("up to");
    expect(db.userEmail.create).not.toHaveBeenCalled();
  });

  it("does not send when the user is over the send limit", async () => {
    db.user.findUnique.mockResolvedValue({ email: "me@personal.test" } as never);
    db.userEmail.findUnique.mockResolvedValue(row() as never);
    allowSend.mockResolvedValue(false);
    await expect(addUserEmail(db, "u1", "me@work.test", deps)).rejects.toThrow("Too many");
    expect(sendVerification).not.toHaveBeenCalled();
  });

  it("does not check other accounts, so it can't reveal who has one", async () => {
    db.user.findUnique.mockResolvedValue({ email: "me@personal.test" } as never);
    db.userEmail.findUnique.mockResolvedValue(null);
    db.userEmail.count.mockResolvedValue(0);
    db.userEmail.create.mockResolvedValue(row() as never);
    await addUserEmail(db, "u1", "me@work.test", deps);
    expect(db.user.findFirst).not.toHaveBeenCalled();
    expect(db.userEmail.findFirst).not.toHaveBeenCalled();
  });
});

describe("verifyUserEmail", () => {
  const pending = (over: Record<string, unknown> = {}) =>
    row({ tokenHash: hashToken("tok"), tokenExpiresAt: new Date(NOW.getTime() + 1000), ...over });

  it("verifies the caller's own address, clears the token and drops other accounts' pending claims", async () => {
    db.userEmail.findUnique.mockResolvedValue(pending() as never);
    db.user.findFirst.mockResolvedValue(null);
    db.userEmail.findFirst.mockResolvedValue(null);

    await expect(verifyUserEmail(db, "u1", "tok", NOW)).resolves.toEqual({ email: "me@work.test" });
    expect(db.userEmail.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: hashToken("tok") } }),
    );
    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.userEmail.update).toHaveBeenCalledWith({
      where: { id: "ue1" },
      data: { verifiedAt: NOW, tokenHash: null, tokenExpiresAt: null },
    });
    expect(db.userEmail.deleteMany).toHaveBeenCalledWith({
      where: { email: "me@work.test", verifiedAt: null, userId: { not: "u1" } },
    });
  });

  it("refuses an expired or unknown link", async () => {
    db.userEmail.findUnique.mockResolvedValue(pending({ tokenExpiresAt: NOW }) as never);
    await expect(verifyUserEmail(db, "u1", "tok", NOW)).rejects.toThrow("expired");
    db.userEmail.findUnique.mockResolvedValue(null);
    await expect(verifyUserEmail(db, "u1", "tok", NOW)).rejects.toThrow("expired");
    expect(db.userEmail.update).not.toHaveBeenCalled();
  });

  it("refuses a link opened by another account", async () => {
    db.userEmail.findUnique.mockResolvedValue(pending({ userId: "u2" }) as never);
    await expect(verifyUserEmail(db, "u1", "tok", NOW)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.userEmail.update).not.toHaveBeenCalled();
  });

  it("refuses an address another account already owns", async () => {
    db.userEmail.findUnique.mockResolvedValue(pending() as never);
    db.user.findFirst.mockResolvedValue({ id: "u2" } as never);
    db.userEmail.findFirst.mockResolvedValue(null);
    await expect(verifyUserEmail(db, "u1", "tok", NOW)).rejects.toMatchObject({ code: "CONFLICT" });

    db.user.findFirst.mockResolvedValue(null);
    db.userEmail.findFirst.mockResolvedValue({ id: "ue9" } as never);
    await expect(verifyUserEmail(db, "u1", "tok", NOW)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.userEmail.update).not.toHaveBeenCalled();
  });
});

describe("removeUserEmail", () => {
  it("only removes the caller's own address", async () => {
    db.userEmail.deleteMany.mockResolvedValue({ count: 0 });
    await expect(removeUserEmail(db, "u1", "ue2")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(db.userEmail.deleteMany).toHaveBeenCalledWith({ where: { id: "ue2", userId: "u1" } });
  });
});

describe("findUserBySenderEmail", () => {
  it("prefers the account email, then a verified extra address", async () => {
    db.user.findFirst.mockResolvedValue({ id: "u1", email: "me@work.test", name: null } as never);
    await expect(findUserBySenderEmail(db, "ME@work.test")).resolves.toMatchObject({ id: "u1" });
    expect(db.userEmail.findFirst).not.toHaveBeenCalled();

    db.user.findFirst.mockResolvedValue(null);
    db.userEmail.findFirst.mockResolvedValue({ user: { id: "u2", email: "x@y.test", name: "X" } } as never);
    await expect(findUserBySenderEmail(db, "Me@Work.test")).resolves.toMatchObject({ id: "u2" });
    expect(db.userEmail.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: "me@work.test", verifiedAt: { not: null } } }),
    );
  });
});
