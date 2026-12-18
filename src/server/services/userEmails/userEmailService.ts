import { createHash, randomBytes } from "node:crypto";

import type { PrismaClient } from "@prisma/client";
import { TRPCError } from "@trpc/server";

/**
 * Extra email addresses a user owns besides their account email (ticket
 * loud.shore). Added on Settings → Profile → Emails and verified by a link sent
 * to the address; only verified ones count. Email-in uses them to recognise a
 * sender (`findUserBySenderEmail`).
 *
 * Self-service on purpose: the address decides who a forwarded email is filed
 * as, so only the person who can read that mailbox may attach it to an account.
 *
 * Adding an address never says whether someone else already has it, so the
 * form can't be used to find out who has an account. That is checked when the
 * link is opened, by which point the person has proven they read the mailbox.
 */

/** Most extra addresses one user may have, verified or not. */
export const MAX_EXTRA_EMAILS = 10;
/** How long a verification link works. */
export const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

export interface UserEmailDeps {
  /** Send the verification email. */
  sendVerification: (params: { to: string; accountEmail: string | null; verifyUrl: string }) => Promise<void>;
  /** Origin the link points at, e.g. https://www.exponential.im. */
  baseUrl: string;
  /** False when this user has sent too many verification emails recently. */
  allowSend: (userId: string) => Promise<boolean>;
  now?: () => Date;
}

export interface UserEmailView {
  id: string;
  email: string;
  verified: boolean;
  createdAt: Date;
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function verifyUrlFor(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/settings/profile?verify_email=${encodeURIComponent(token)}`;
}

function toView(row: { id: string; email: string; verifiedAt: Date | null; createdAt: Date }): UserEmailView {
  return { id: row.id, email: row.email, verified: row.verifiedAt !== null, createdAt: row.createdAt };
}

export async function listUserEmails(db: PrismaClient, userId: string): Promise<UserEmailView[]> {
  const rows = await db.userEmail.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    select: { id: true, email: true, verifiedAt: true, createdAt: true },
  });
  return rows.map(toView);
}

/** Issue a fresh link for one of the user's unverified rows and email it. */
async function issueAndSend(
  db: PrismaClient,
  deps: UserEmailDeps,
  userId: string,
  row: { id: string; email: string },
): Promise<void> {
  if (!(await deps.allowSend(userId))) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many verification emails. Try again in an hour.",
    });
  }
  const now = deps.now?.() ?? new Date();
  const token = randomBytes(32).toString("base64url");
  await db.userEmail.update({
    where: { id: row.id },
    data: { tokenHash: hashToken(token), tokenExpiresAt: new Date(now.getTime() + VERIFY_TTL_MS) },
  });
  const account = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
  await deps.sendVerification({
    to: row.email,
    accountEmail: account?.email ?? null,
    verifyUrl: verifyUrlFor(deps.baseUrl, token),
  });
}

/**
 * Add an address and email it a verification link. Adding an address the user
 * already has but hasn't verified just sends a fresh link.
 */
export async function addUserEmail(
  db: PrismaClient,
  userId: string,
  rawEmail: string,
  deps: UserEmailDeps,
): Promise<UserEmailView> {
  const email = normaliseEmail(rawEmail);
  const account = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (account?.email && normaliseEmail(account.email) === email) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "That's already your account email." });
  }

  const existing = await db.userEmail.findUnique({
    where: { userId_email: { userId, email } },
    select: { id: true, email: true, verifiedAt: true, createdAt: true },
  });
  if (existing?.verifiedAt) {
    throw new TRPCError({ code: "CONFLICT", message: "You've already added and verified that address." });
  }

  let row = existing;
  if (!row) {
    const count = await db.userEmail.count({ where: { userId } });
    if (count >= MAX_EXTRA_EMAILS) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `You can add up to ${MAX_EXTRA_EMAILS} addresses. Remove one first.`,
      });
    }
    row = await db.userEmail.create({
      data: { userId, email },
      select: { id: true, email: true, verifiedAt: true, createdAt: true },
    });
  }

  await issueAndSend(db, deps, userId, row);
  return toView(row);
}

/** Send a fresh verification link for one of the user's unverified addresses. */
export async function resendUserEmailVerification(
  db: PrismaClient,
  userId: string,
  id: string,
  deps: UserEmailDeps,
): Promise<void> {
  const row = await db.userEmail.findFirst({
    where: { id, userId },
    select: { id: true, email: true, verifiedAt: true },
  });
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Address not found." });
  if (row.verifiedAt) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "That address is already verified." });
  }
  await issueAndSend(db, deps, userId, row);
}

/** Remove one of the user's addresses. It stops counting at once. */
export async function removeUserEmail(db: PrismaClient, userId: string, id: string): Promise<void> {
  const { count } = await db.userEmail.deleteMany({ where: { id, userId } });
  if (count === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Address not found." });
}

/**
 * Mark an address verified from the token in its link. The link only works
 * for the account that added the address, and only while no other account
 * owns the address (as its account email or a verified extra address).
 */
export async function verifyUserEmail(
  db: PrismaClient,
  userId: string,
  token: string,
  now: Date = new Date(),
): Promise<{ email: string }> {
  const row = await db.userEmail.findUnique({
    where: { tokenHash: hashToken(token) },
    select: { id: true, userId: true, email: true, tokenExpiresAt: true },
  });
  if (!row?.tokenExpiresAt || row.tokenExpiresAt.getTime() <= now.getTime()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This link has expired or was already used. Send a new one from Settings → Profile.",
    });
  }
  if (row.userId !== userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Open this link while signed in to the account that added the address.",
    });
  }

  return db.$transaction(async (tx) => {
    // Two accounts verifying the same address at once must not both win.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-email:${row.email}`}))`;

    const [accountOwner, verifiedOwner] = await Promise.all([
      tx.user.findFirst({
        where: { email: { equals: row.email, mode: "insensitive" }, id: { not: userId } },
        select: { id: true },
      }),
      tx.userEmail.findFirst({
        where: { email: row.email, verifiedAt: { not: null }, userId: { not: userId } },
        select: { id: true },
      }),
    ]);
    if (accountOwner ?? verifiedOwner) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "That address already belongs to another Exponential account.",
      });
    }

    await tx.userEmail.update({
      where: { id: row.id },
      data: { verifiedAt: now, tokenHash: null, tokenExpiresAt: null },
    });
    // Other accounts' pending claims on this address can never verify now.
    await tx.userEmail.deleteMany({
      where: { email: row.email, verifiedAt: null, userId: { not: userId } },
    });
    return { email: row.email };
  });
}

/**
 * The user an inbound email's From address belongs to: the account whose
 * account email it is, else the account that verified it as an extra address.
 */
export async function findUserBySenderEmail(
  db: PrismaClient,
  fromEmail: string,
): Promise<{ id: string; email: string | null; name: string | null } | null> {
  const email = normaliseEmail(fromEmail);
  const byAccount = await db.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, email: true, name: true },
  });
  if (byAccount) return byAccount;
  const extra = await db.userEmail.findFirst({
    where: { email, verifiedAt: { not: null } },
    select: { user: { select: { id: true, email: true, name: true } } },
  });
  return extra?.user ?? null;
}
