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
import { reportHandledErrorServer } from "~/server/utils/reportHandledErrorServer";

/** Largest single attachment filed. Postmark caps a whole inbound message at 35 MB. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Most attachments filed from one email. */
export const MAX_ATTACHMENTS = 20;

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
  storeFile: (path: string, bytes: Buffer, contentType: string) => Promise<StoredFile>;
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
async function resolveAddress(db: PrismaClient, payload: PostmarkInbound) {
  const domain = emailInboundDomain();
  for (const recipient of inboundRecipients(payload)) {
    const token = parseEmailInToken(recipient, domain);
    if (!token) continue;
    const link = await resolveChannelLink(db, EMAIL_IN_PROVIDER, token);
    if (link) return link;
  }
  return null;
}

/**
 * Claim the message for processing. A retry of a message already filed (or
 * in flight) is a duplicate; a retry of one that failed is reprocessed.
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
): Promise<{ id: string } | { duplicateOf: string }> {
  const existing = await db.inboundEmail.findUnique({
    where: { messageId: data.messageId },
    select: { id: true, status: true },
  });
  if (existing) {
    if (existing.status !== "failed") return { duplicateOf: existing.id };
    const claimed = await db.inboundEmail.updateMany({
      where: { id: existing.id, status: "failed" },
      data: { status: "processing", error: null },
    });
    return claimed.count === 1 ? { id: existing.id } : { duplicateOf: existing.id };
  }
  try {
    const row = await db.inboundEmail.create({ data, select: { id: true } });
    return row;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const row = await db.inboundEmail.findUnique({
        where: { messageId: data.messageId },
        select: { id: true },
      });
      return { duplicateOf: row?.id ?? "" };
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

  // 1. The address.
  const link = await resolveAddress(db, payload);
  if (!link) {
    return reject("no_address", { senderDomain: senderDomain(fromEmail) });
  }
  const detail = { channelLinkId: link.id, senderDomain: senderDomain(fromEmail) };

  // 2. The sender: a member of the address's workspace. Their account email was
  // proven at sign-in, and step 3 proves this message really came from it.
  const sender = await db.user.findFirst({
    where: { email: { equals: fromEmail, mode: "insensitive" } },
    select: { id: true, email: true, name: true },
  });
  if (!sender?.email) return reject("unknown_sender", detail);
  const membership = await getWorkspaceMembership(db, sender.id, link.workspaceId);
  if (!membership) return reject("not_a_member", detail);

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
    return { status: "duplicate", inboundEmailId: claim.duplicateOf };
  }

  try {
    return await fileEmail(db, payload, deps, {
      inboundEmailId: claim.id,
      link,
      sender: { id: sender.id, email: sender.email, name: sender.name },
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
    link: { id: string; workspaceId: string; projectId: string | null };
    sender: { id: string; email: string; name: string | null };
    subject: string;
  },
): Promise<InboundOutcome> {
  const { inboundEmailId, link, sender, subject } = ctx;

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
  for (const attachment of candidates) {
    const bytes = Buffer.from(attachment.Content, "base64");
    if (stored.length >= MAX_ATTACHMENTS || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      skipped.push(attachment.Name);
      continue;
    }
    const mimeType = attachment.ContentType.split(";")[0]!.trim().toLowerCase();
    const file = await deps.storeFile(
      `email-in/${link.workspaceId}/${inboundEmailId}/${stored.length + 1}-${safeFileName(attachment.Name)}`,
      bytes,
      mimeType || "application/octet-stream",
    );
    stored.push({
      name: attachment.Name,
      mimeType,
      bytes: bytes.byteLength,
      url: file.url,
      extractable: EXTRACTABLE_MIMES.has(mimeType),
    });
  }

  const sentAt = parseDate(payload.Date);
  const fromName = payload.FromFull.Name?.trim();
  const fromLabel = fromName ? `${fromName} <${sender.email}>` : sender.email;
  const title = (subject || "Forwarded email").slice(0, 200);

  const header = [
    `**From:** ${fromLabel}`,
    ...(sentAt ? [`**Date:** ${sentAt.toUTCString()}`] : []),
    `**Subject:** ${subject || "(no subject)"}`,
  ].join("  \n");
  const attachmentSection =
    stored.length + skipped.length === 0
      ? ""
      : [
          "",
          "## Attachments",
          "",
          ...stored.map((f) => `- [${escapeLabel(f.name)}](${f.url}) (${formatBytes(f.bytes)})`),
          ...skipped.map((name) => `- ${escapeLabel(name)} (not filed: too large or too many)`),
        ].join("\n");
  const fixed = `${header}\n\n---\n\n\n${attachmentSection}`;
  const bodyText = inboundBodyText(payload, htmlToMarkdown).slice(
    0,
    TEXT_LIMITS.HUGE - fixed.length - 100,
  );
  const body = `${header}\n\n---\n\n${bodyText || "_(empty body)_"}\n${attachmentSection}`;

  const page = await deps.createPage(sender, {
    workspaceId: link.workspaceId,
    projectId: link.projectId,
    title,
    body,
    source: `Email from ${sender.email}${sentAt ? `, ${sentAt.toISOString().slice(0, 10)}` : ""}`.slice(0, 500),
    asOf: sentAt,
    note: "Filed from a forwarded email (Email-in)",
  });

  const documentIds: string[] = [];
  for (const file of stored) {
    const document = await db.document.create({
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
    });
    documentIds.push(document.id);
  }

  await db.inboundEmail.update({
    where: { id: inboundEmailId },
    data: { status: "filed", knowledgePageId: page.id, attachmentCount: documentIds.length, error: null },
  });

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
      to: sender.email,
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
