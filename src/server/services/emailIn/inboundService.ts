/**
 * Email-in V1 (ticket plum.owl, D-0110..D-0112): file a forwarded email and
 * reply with a link. The webhook route authenticates the request and parses
 * the payload; this module decides whether to accept it and files it.
 *
 * Accepted only when ALL hold, else dropped silently (no reply, so the address
 * cannot bounce spam) and reported:
 * 1. a recipient is an active Email-in address (`resolveChannelLink`);
 * 2. the From address belongs to a member of that address's workspace;
 * 3. SPF and DKIM pass (`checkSenderAuthentication`).
 *
 * Accepted mail becomes a Page, created as the sender through `page.create`
 * (so its placement checks apply), plus one `Document` per attachment, tied to
 * the Page so its access follows the Page. Attachment text is embedded later
 * by the `ingest-email-attachments` cron, never here.
 *
 * Email content is data. Nothing in it is ever run or followed.
 */
import { createHmac } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";

import {
  EMAIL_IN_PROVIDER,
  emailInboundDomain,
  parseEmailInToken,
} from "~/lib/emailIn/address";
import {
  checkSenderAuthentication,
  fileableAttachments,
  inboundBodyText,
  inboundHeader,
  inboundRecipients,
  type PostmarkInbound,
} from "~/lib/emailIn/postmarkInbound";
import { htmlToMarkdown } from "~/lib/content/contentFormat";
import { TEXT_LIMITS } from "~/lib/text-limits";
import { getWorkspaceMembership } from "~/server/services/access";
import { resolveChannelLink } from "~/server/services/channelLinkService";
import { pageWebUrl } from "~/server/services/pages/pageUrl";
import { findUserBySenderEmail } from "~/server/services/userEmails/userEmailService";
import { reportHandledErrorServer } from "~/server/utils/reportHandledErrorServer";

/** Largest single attachment filed. Postmark caps a whole inbound message at 35 MB. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Most attachments filed from one email. */
export const MAX_ATTACHMENTS = 20;
/**
 * A claim still `processing` after this long belongs to a request that died
 * (the webhook's maxDuration is 60 s), so a retry may take it over.
 */
export const PROCESSING_LEASE_MS = 2 * 60 * 1000;

/** Types `extractText` can read; anything else is stored but not searchable. */
const EXTRACTABLE_MIMES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/html",
]);

export type InboundRejection =
  | "no_address"
  | "unknown_sender"
  | "not_a_member"
  | "unauthenticated"
  /** A member who may not add pages here (a viewer, or no edit access to the project). */
  | "not_allowed";

export type InboundOutcome =
  | { status: "rejected"; reason: InboundRejection }
  | { status: "duplicate"; inboundEmailId: string }
  /**
   * Another request is filing this email right now. Not acknowledged, so
   * Postmark retries: if that request dies, a later retry takes over once the
   * lease runs out, instead of the email being lost.
   */
  | { status: "in_flight"; inboundEmailId: string }
  | {
      status: "filed";
      inboundEmailId: string;
      pageId: string;
      pageUrl: string;
      documentIds: string[];
      replied: boolean;
    };

export interface StoredFile {
  url: string;
}

/** Side effects, injected so tests run without Vercel Blob or Postmark. */
export interface InboundDeps {
  /**
   * Store a file at exactly `path`, or return the file already there, so a
   * retry of the same email gets the same URLs.
   */
  storeFile: (path: string, bytes: Buffer, contentType: string) => Promise<StoredFile>;
  /** Delete a stored file; used when no Page was filed to link it. */
  deleteFile: (url: string) => Promise<void>;
  createPage: (
    sender: { id: string; email: string; name: string | null },
    input: {
      workspaceId: string;
      projectId: string | null;
      title: string;
      body: string;
      source: string;
      asOf: Date | null;
      note: string;
    },
  ) => Promise<{ id: string; url: string | null }>;
  sendReply: (params: {
    to: string;
    workspaceId: string;
    originalSubject: string;
    originalMessageId: string | null;
    pageTitle: string;
    pageUrl: string;
    placeName: string;
    attachmentNames: string[];
  }) => Promise<void>;
}

function reject(
  reason: InboundRejection,
  detail: Record<string, string>,
): InboundOutcome {
  // `kind` is not a reportable kind, so this reaches Sentry/GlitchTip as an
  // event and never files a ticket per spam message.
  reportHandledErrorServer(new Error(`Email-in rejected: ${reason}`), {
    area: "emailIn.rejected",
    kind: "email_in_rejected",
    context: detail,
  });
  return { status: "rejected", reason };
}

function senderDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

/** A file name safe as one path segment of a Blob key. */
function safeFileName(name: string): string {
  const cleaned = name.replace(/[^\w.\- ]+/g, "_").replace(/\s+/g, "_").slice(-120);
  return cleaned.length > 0 ? cleaned : "attachment";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Escape Markdown link-label syntax in a user-written file name. */
function escapeLabel(text: string): string {
  return text.replace(/[[\]\\]/g, "\\$&");
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Find the Email-in link the message was sent to. */
/**
 * Every live Email-in address the email was sent to, the address Postmark
 * delivered it for first.
 */
async function resolveAddresses(db: PrismaClient, payload: PostmarkInbound) {
  const domain = emailInboundDomain();
  const links: NonNullable<Awaited<ReturnType<typeof resolveChannelLink>>>[] = [];
  for (const recipient of inboundRecipients(payload)) {
    const token = parseEmailInToken(recipient, domain);
    if (!token) continue;
    const link = await resolveChannelLink(db, EMAIL_IN_PROVIDER, token);
    if (link && !links.some((l) => l.id === link.id)) links.push(link);
  }
  return links;
}

/**
 * Claim the message for processing. A retry of a message already filed is a
 * duplicate; one still being filed is in flight. A retry of one that failed, or whose claim
 * outlived its lease because the request died, is reprocessed; it carries the
 * Page that attempt created, if any, so the retry reuses it.
 */
async function claimMessage(
  db: PrismaClient,
  data: {
    messageId: string;
    channelLinkId: string;
    workspaceId: string;
    senderUserId: string;
    fromEmail: string;
    subject: string | null;
  },
): Promise<
  | { id: string; knowledgePageId: string | null }
  | { duplicateOf: string; inFlight: boolean }
> {
  const existing = await db.inboundEmail.findUnique({
    where: { messageId: data.messageId },
    select: { id: true, status: true, knowledgePageId: true },
  });
  if (existing) {
    // Retaking a claim refreshes updatedAt, which restarts the lease.
    const claimed = await db.inboundEmail.updateMany({
      where: {
        id: existing.id,
        OR: [
          { status: "failed" },
          { status: "processing", updatedAt: { lt: new Date(Date.now() - PROCESSING_LEASE_MS) } },
        ],
      },
      data: { status: "processing", error: null },
    });
    return claimed.count === 1
      ? { id: existing.id, knowledgePageId: existing.knowledgePageId }
      : { duplicateOf: existing.id, inFlight: existing.status !== "filed" };
  }
  try {
    const row = await db.inboundEmail.create({ data, select: { id: true } });
    return { id: row.id, knowledgePageId: null };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const row = await db.inboundEmail.findUnique({
        where: { messageId: data.messageId },
        select: { id: true },
      });
      // Another request created the row a moment ago and is filing it.
      return { duplicateOf: row?.id ?? "", inFlight: true };
    }
    throw error;
  }
}

/** Accept or drop one inbound email; file it when accepted. */
export async function handleInboundEmail(
  db: PrismaClient,
  payload: PostmarkInbound,
  deps: InboundDeps,
): Promise<InboundOutcome> {
  const fromEmail = payload.FromFull.Email.trim().toLowerCase();

  // 1. The addresses.
  const links = await resolveAddresses(db, payload);
  if (links.length === 0) {
    return reject("no_address", { senderDomain: senderDomain(fromEmail) });
  }
  let detail = { channelLinkId: links[0]!.id, senderDomain: senderDomain(fromEmail) };

  // 2. The sender: a member of the address's workspace. The From address is
  // their account email (proven at sign-in) or an extra address they verified
  // on their profile (ticket loud.shore); step 3 proves this message really
  // came from it.
  const user = await findUserBySenderEmail(db, fromEmail);
  if (!user) return reject("unknown_sender", detail);
  // `email` is the account email, for acting as the user; `fromEmail` is the
  // address this message came from, for the Page header and the reply.
  const sender = { id: user.id, email: user.email ?? fromEmail, name: user.name };
  // An email sent to several addresses is filed once, at the first one whose
  // workspace the sender belongs to; addresses of other workspaces are
  // ignored rather than rejecting the email.
  let link: (typeof links)[number] | null = null;
  for (const candidate of links) {
    if (await getWorkspaceMembership(db, sender.id, candidate.workspaceId)) {
      link = candidate;
      break;
    }
  }
  if (!link) return reject("not_a_member", detail);
  detail = { channelLinkId: link.id, senderDomain: senderDomain(fromEmail) };

  // 3. SPF and DKIM.
  const auth = checkSenderAuthentication(payload);
  if (!auth.spf || !auth.dkim) {
    return reject("unauthenticated", { ...detail, reasons: auth.reasons.join("; ") });
  }

  const subject = payload.Subject?.trim() ?? "";
  const claim = await claimMessage(db, {
    messageId: payload.MessageID,
    channelLinkId: link.id,
    workspaceId: link.workspaceId,
    senderUserId: sender.id,
    fromEmail,
    subject: subject || null,
  });
  if ("duplicateOf" in claim) {
    return claim.inFlight
      ? { status: "in_flight", inboundEmailId: claim.duplicateOf }
      : { status: "duplicate", inboundEmailId: claim.duplicateOf };
  }

  try {
    return await fileEmail(db, payload, deps, {
      inboundEmailId: claim.id,
      existingPageId: claim.knowledgePageId,
      link,
      sender,
      fromEmail,
      subject,
    });
  } catch (error) {
    await db.inboundEmail.update({
      where: { id: claim.id },
      data: {
        status: "failed",
        error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
      },
    });
    // Refused by the page's placement rules: final, so answer 200 and let
    // Postmark stop. Anything else is thrown for Postmark to retry.
    if (error instanceof TRPCError && (error.code === "FORBIDDEN" || error.code === "NOT_FOUND")) {
      return reject("not_allowed", { ...detail, message: error.message });
    }
    throw error;
  }
}

async function fileEmail(
  db: PrismaClient,
  payload: PostmarkInbound,
  deps: InboundDeps,
  ctx: {
    inboundEmailId: string;
    /** The Page an earlier, failed attempt at this email created. */
    existingPageId: string | null;
    link: { id: string; workspaceId: string; projectId: string | null };
    sender: { id: string; email: string; name: string | null };
    /** The address the email came from: the account email or a verified extra one. */
    fromEmail: string;
    subject: string;
  },
): Promise<InboundOutcome> {
  const { inboundEmailId, existingPageId, link, sender, fromEmail, subject } = ctx;
  const folder = emailFolder(link.workspaceId, inboundEmailId);

  // Store the files first: the Page body links to them.
  const candidates = fileableAttachments(payload);
  const stored: {
    name: string;
    mimeType: string;
    bytes: number;
    url: string;
    extractable: boolean;
  }[] = [];
  const skipped: string[] = [];
  // Converted before any file is stored, so a parse failure leaves nothing behind.
  const rawBodyText = inboundBodyText(payload, htmlToMarkdown);
  for (const attachment of candidates) {
    const bytes = Buffer.from(attachment.Content, "base64");
    if (stored.length >= MAX_ATTACHMENTS || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      skipped.push(attachment.Name);
      continue;
    }
    const mimeType = attachment.ContentType.split(";")[0]!.trim().toLowerCase();
    let file: StoredFile;
    try {
      file = await deps.storeFile(
        `${folder}/${stored.length + 1}-${safeFileName(attachment.Name)}`,
        bytes,
        mimeType || "application/octet-stream",
      );
    } catch (error) {
      // The files stored so far have no Page to link them.
      await deleteStoredFiles(deps, stored, inboundEmailId);
      throw error;
    }
    stored.push({
      name: attachment.Name,
      mimeType,
      bytes: bytes.byteLength,
      url: file.url,
      extractable: EXTRACTABLE_MIMES.has(mimeType),
    });
  }

  const sentAt = parseDate(payload.Date);
  // Sender-written text in the header and labels is capped, so the fixed part
  // of the body always leaves room under the Page body limit.
  const fromName = payload.FromFull.Name?.trim().slice(0, 200);
  const fromLabel = fromName ? `${fromName} <${fromEmail}>` : fromEmail;
  const title = (subject || "Forwarded email").slice(0, 200);

  const header = [
    `**From:** ${fromLabel}`,
    ...(sentAt ? [`**Date:** ${sentAt.toUTCString()}`] : []),
    `**Subject:** ${subject.slice(0, 500) || "(no subject)"}`,
  ].join("  \n");
  const attachmentSection =
    stored.length + skipped.length === 0
      ? ""
      : [
          "",
          "## Attachments",
          "",
          ...stored.map((f) => `- [${escapeLabel(f.name.slice(0, 200))}](${f.url}) (${formatBytes(f.bytes)})`),
          ...skipped.map((name) => `- ${escapeLabel(name.slice(0, 200))} (not filed: too large or too many)`),
        ].join("\n");
  const fixed = `${header}\n\n---\n\n\n${attachmentSection}`;
  const bodyText = rawBodyText.slice(
    0,
    Math.max(TEXT_LIMITS.HUGE - fixed.length - 100, 0),
  );
  const body = `${header}\n\n---\n\n${bodyText || "_(empty body)_"}\n${attachmentSection}`;

  // A retry reuses the Page an earlier attempt created. Its body links the same
  // file URLs, because the paths are the same and storeFile overwrites.
  const reused = existingPageId
    ? await db.knowledgePage.findFirst({
        where: { id: existingPageId, workspaceId: link.workspaceId },
        select: { id: true, workspace: { select: { slug: true } } },
      })
    : null;
  let page: { id: string; url: string | null };
  if (reused) {
    page = { id: reused.id, url: reused.workspace ? pageWebUrl(reused.workspace.slug, reused.id) : null };
  } else {
    try {
      page = await deps.createPage(sender, {
        workspaceId: link.workspaceId,
        projectId: link.projectId,
        title,
        body,
        source: `Email from ${fromEmail}${sentAt ? `, ${sentAt.toISOString().slice(0, 10)}` : ""}`.slice(0, 500),
        asOf: sentAt,
        note: "Filed from a forwarded email (Email-in)",
      });
    } catch (error) {
      // No Page links the files, so don't leave them on Blob. A retry stores
      // them again at the same paths.
      await deleteStoredFiles(deps, stored, inboundEmailId);
      throw error;
    }
  }
  if (!reused) {
    // Recorded before anything else can fail, so a retry finds it.
    await db.inboundEmail.update({
      where: { id: inboundEmailId },
      data: { knowledgePageId: page.id },
    });
  }

  // The Documents and the filed status land together or not at all. Any
  // Documents for this Page are replaced, so a retry never doubles them.
  const replaced = await db.document.findMany({
    where: { knowledgePageId: page.id, sourceType: "email_attachment" },
    select: { id: true },
  });
  const written = await db.$transaction([
    db.knowledgeChunk.deleteMany({
      where: { sourceType: "document", sourceId: { in: replaced.map((d) => d.id) } },
    }),
    db.document.deleteMany({
      where: { knowledgePageId: page.id, sourceType: "email_attachment" },
    }),
    ...stored.map((file) =>
      db.document.create({
        data: {
        workspaceId: link.workspaceId,
        uploadedById: sender.id,
        knowledgePageId: page.id,
        title: file.name.slice(0, 500),
        description: subject ? `Attached to the email "${subject.slice(0, 200)}"` : null,
        sourceType: "email_attachment",
        sourceUri: file.url,
        mimeType: file.mimeType,
        byteSize: file.bytes,
        // Embedded by the ingest-email-attachments cron; a type extractText
        // cannot read is stored for download only.
        ingestionStatus: file.extractable ? "pending" : "failed",
        ingestionError: file.extractable ? null : `Text extraction does not support ${file.mimeType}`,
        },
        select: { id: true },
      }),
    ),
    db.inboundEmail.update({
      where: { id: inboundEmailId },
      data: { status: "filed", knowledgePageId: page.id, attachmentCount: stored.length, error: null },
    }),
  ]);
  const documentIds = (written.slice(2, 2 + stored.length) as { id: string }[]).map((d) => d.id);

  const pageUrl = page.url ?? "";
  let replied = false;
  try {
    const [workspace, project] = await Promise.all([
      db.workspace.findUnique({ where: { id: link.workspaceId }, select: { name: true } }),
      link.projectId
        ? db.project.findUnique({ where: { id: link.projectId }, select: { name: true } })
        : Promise.resolve(null),
    ]);
    await deps.sendReply({
      to: fromEmail,
      workspaceId: link.workspaceId,
      originalSubject: subject,
      originalMessageId: inboundHeader(payload, "Message-ID"),
      pageTitle: title,
      pageUrl,
      placeName: [workspace?.name ?? "your workspace", project?.name].filter(Boolean).join(" / "),
      attachmentNames: stored.map((f) => f.name),
    });
    replied = true;
  } catch (error) {
    // The email is filed; a failed reply must not make Postmark retry it.
    reportHandledErrorServer(error, {
      area: "emailIn.reply",
      context: { inboundEmailId, pageId: page.id },
    });
  }

  return { status: "filed", inboundEmailId, pageId: page.id, pageUrl, documentIds, replied };
}

/**
 * Where an email's files are stored. The same email always maps to the same
 * folder, so a retry overwrites its own files instead of adding copies. The
 * HMAC segment keeps the public URL unguessable, which the random suffix Blob
 * would otherwise add did.
 */
function emailFolder(workspaceId: string, inboundEmailId: string): string {
  const key = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET ?? "";
  const secret = createHmac("sha256", key).update(`email-in:${inboundEmailId}`).digest("hex").slice(0, 24);
  return `email-in/${workspaceId}/${inboundEmailId}-${secret}`;
}

async function deleteStoredFiles(
  deps: InboundDeps,
  stored: { url: string }[],
  inboundEmailId: string,
): Promise<void> {
  const results = await Promise.allSettled(stored.map((file) => deps.deleteFile(file.url)));
  const failed = results.filter((r) => r.status === "rejected").length;
  if (failed > 0) {
    reportHandledErrorServer(new Error(`Could not delete ${failed} Email-in file(s)`), {
      area: "emailIn.cleanup",
      context: { inboundEmailId },
    });
  }
}
