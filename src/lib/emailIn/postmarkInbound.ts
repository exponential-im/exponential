/**
 * Postmark's inbound webhook payload (D-0110), and the checks Email-in makes
 * on it before anything is filed. Pure: the route parses, these decide.
 *
 * https://postmarkapp.com/developer/webhooks/inbound-webhook
 *
 * Everything in the payload is data written by whoever sent the email. V1
 * stores it and never acts on it.
 */
import { z } from "zod";

const recipientSchema = z.object({
  Email: z.string(),
  Name: z.string().optional().nullable(),
  MailboxHash: z.string().optional().nullable(),
});

const headerSchema = z.object({ Name: z.string(), Value: z.string() });

const attachmentSchema = z.object({
  Name: z.string(),
  Content: z.string(),
  ContentType: z.string(),
  ContentLength: z.number().optional(),
  ContentID: z.string().optional().nullable(),
});

export const postmarkInboundSchema = z.object({
  MessageID: z.string().min(1),
  From: z.string().optional().nullable(),
  FromFull: recipientSchema,
  To: z.string().optional().nullable(),
  ToFull: z.array(recipientSchema).default([]),
  CcFull: z.array(recipientSchema).default([]),
  BccFull: z.array(recipientSchema).default([]),
  /** Set when the address was reached by forwarding or as a Bcc. */
  OriginalRecipient: z.string().optional().nullable(),
  Subject: z.string().optional().nullable(),
  Date: z.string().optional().nullable(),
  TextBody: z.string().optional().nullable(),
  HtmlBody: z.string().optional().nullable(),
  StrippedTextReply: z.string().optional().nullable(),
  Headers: z.array(headerSchema).default([]),
  Attachments: z.array(attachmentSchema).default([]),
});

export type PostmarkInbound = z.infer<typeof postmarkInboundSchema>;
export type PostmarkInboundAttachment = z.infer<typeof attachmentSchema>;

/** Every address the message was delivered to, original recipient first. */
export function inboundRecipients(payload: PostmarkInbound): string[] {
  const all = [
    payload.OriginalRecipient ?? "",
    ...payload.ToFull.map((r) => r.Email),
    ...payload.CcFull.map((r) => r.Email),
    ...payload.BccFull.map((r) => r.Email),
  ];
  return [...new Set(all.map((a) => a.trim()).filter((a) => a.length > 0))];
}

/** One header's first value, or null. */
export function inboundHeader(payload: PostmarkInbound, name: string): string | null {
  const wanted = name.toLowerCase();
  return payload.Headers.find((h) => h.Name.toLowerCase() === wanted)?.Value ?? null;
}

export interface SenderAuthentication {
  spf: boolean;
  dkim: boolean;
  /** Why it failed, for the report. Never shown to the sender. */
  reasons: string[];
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * Read SPF and DKIM results from what Postmark's receiving servers recorded.
 *
 * - SPF: Postmark's `Received-SPF` header starting `Pass`, or `SPF_PASS` in
 *   its SpamAssassin `X-Spam-Tests` header.
 * - DKIM: `DKIM_VALID_AU` in `X-Spam-Tests`: a valid signature from the
 *   author's (From) domain, so a forger cannot pass by signing with a domain
 *   of their own.
 *
 * Both must pass. Only the FIRST occurrence of each header is read: Postmark
 * prepends its own, and anything the sender wrote sits below it. A header
 * Postmark does not add (`Authentication-Results`) is never trusted, because
 * a sender could write one claiming any result.
 *
 * This depends on spam filtering being ON for the Postmark inbound stream:
 * Postmark adds `X-Spam-Tests` only then. With it off, the first copy is the
 * sender's own and can be forged. See dev-docs/EMAIL_IN.md, Setup step 2.
 */
export function checkSenderAuthentication(payload: PostmarkInbound): SenderAuthentication {
  const reasons: string[] = [];
  const spamTests = (inboundHeader(payload, "X-Spam-Tests") ?? "")
    .split(/[\s,]+/)
    .map((t) => t.trim().toUpperCase());

  const receivedSpf = inboundHeader(payload, "Received-SPF");
  const spf = (receivedSpf !== null && /^\s*pass\b/i.test(receivedSpf)) || spamTests.includes("SPF_PASS");
  if (!spf) reasons.push(`spf: ${receivedSpf ?? "no Received-SPF header"}`);

  const dkim = spamTests.includes("DKIM_VALID_AU");
  if (!dkim) {
    reasons.push(
      `dkim: no DKIM_VALID_AU for ${domainOf(payload.FromFull.Email)} (X-Spam-Tests: ${spamTests.filter((t) => t.startsWith("DKIM")).join(",") || "none"})`,
    );
  }

  return { spf, dkim, reasons };
}

/**
 * The body to file, as Markdown-ish text: the plain-text part when there is
 * one (forwarded mail keeps the original under a "Forwarded message" line),
 * else the HTML part converted by `htmlToMarkdown`.
 */
export function inboundBodyText(
  payload: PostmarkInbound,
  htmlToMarkdown: (html: string) => string,
): string {
  const text = payload.TextBody?.trim();
  if (text) return text;
  const html = payload.HtmlBody?.trim();
  return html ? htmlToMarkdown(html).trim() : "";
}

/**
 * Inline images (signatures, logos) carry a `ContentID` and are referenced
 * from the HTML. They are not what someone forwards an email to file.
 */
export function fileableAttachments(payload: PostmarkInbound): PostmarkInboundAttachment[] {
  return payload.Attachments.filter((a) => !(a.ContentID && a.ContentType.startsWith("image/")));
}
