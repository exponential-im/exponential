import { timingSafeEqual } from "node:crypto";
import { type NextRequest, NextResponse } from "next/server";

import { deleteFromBlob, findBlobByPathname, uploadBufferToBlob } from "~/lib/blob";
import { postmarkInboundSchema } from "~/lib/emailIn/postmarkInbound";
import { appRouter } from "~/server/api/root";
import { createCallerFactory } from "~/server/api/trpc";
import { db } from "~/server/db";
import { sendEmailInReceiptEmail } from "~/server/services/EmailService";
import { handleInboundEmail, type InboundDeps } from "~/server/services/emailIn/inboundService";
import { reportHandledErrorServer } from "~/server/utils/reportHandledErrorServer";

// Blob uploads and the page write run in-request; embedding does not (cron).
export const maxDuration = 60;

/**
 * Email-in webhook (D-0110): Postmark POSTs each email received on the inbound
 * domain here as JSON.
 *
 * Postmark does not sign inbound webhooks, so the URL carries HTTP basic auth
 * (`https://user:password@…/api/webhooks/email`), checked in constant time
 * against `EMAIL_INBOUND_WEBHOOK_USER` / `EMAIL_INBOUND_WEBHOOK_PASSWORD`. Unset
 * credentials refuse every request.
 *
 * Status codes are for Postmark: 200 means "done, don't retry" (filed, a
 * duplicate, or rejected on purpose); 5xx means "retry later", including an
 * email another request is still filing, so a request that dies mid-filing
 * never leaves Postmark believing it was delivered. A rejected email
 * gets no reply, so the address cannot be used to bounce spam.
 *
 * Vercel caps a request body at 4.5 MB, so an email whose attachments are
 * larger than about 3 MB never reaches this route.
 */
function credentialsMatch(header: string | null): boolean | null {
  const user = process.env.EMAIL_INBOUND_WEBHOOK_USER;
  const password = process.env.EMAIL_INBOUND_WEBHOOK_PASSWORD;
  if (!user || !password) return null;
  const expected = Buffer.from(`Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`);
  const provided = Buffer.from(header ?? "");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

const createCaller = createCallerFactory(appRouter);

const deps: InboundDeps = {
  storeFile: async (path, bytes, contentType) => {
    // A fixed path per email (the service makes it unguessable). A retry finds
    // the file an earlier attempt stored there and reuses it, so it relies on
    // neither overwrite semantics of Blob's put.
    const existing = await findBlobByPathname(path);
    if (existing) return { url: existing };
    const blob = await uploadBufferToBlob(bytes, path, contentType, { addRandomSuffix: false });
    return { url: blob.url };
  },
  deleteFile: deleteFromBlob,
  // Created as the sender, so `page.create`'s placement checks, revision and
  // activity records, and search indexing all apply as if they had made it.
  createPage: async (sender, input) => {
    const caller = createCaller({
      db,
      session: {
        user: { id: sender.id, email: sender.email, name: sender.name, image: null, isAdmin: false },
        expires: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      },
      tokenType: undefined,
      agentRunId: undefined,
      headers: new Headers(),
    });
    const page = await caller.page.create(input);
    return { id: page.id, url: page.url };
  },
  sendReply: sendEmailInReceiptEmail,
};

export async function POST(request: NextRequest) {
  const authorized = credentialsMatch(request.headers.get("authorization"));
  if (authorized === null) {
    console.error("[emailIn] EMAIL_INBOUND_WEBHOOK_USER / _PASSWORD are not set; refusing");
    return NextResponse.json({ error: "Email-in is not configured" }, { status: 503 });
  }
  if (!authorized) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "WWW-Authenticate": 'Basic realm="email-in"' } },
    );
  }

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  const parsed = postmarkInboundSchema.safeParse(json);
  if (!parsed.success) {
    reportHandledErrorServer(new Error("Email-in payload did not match Postmark's inbound shape"), {
      area: "emailIn.payload",
      context: { issues: parsed.error.issues.slice(0, 5).map((i) => i.path.join(".")).join(", ") },
    });
    // 200: a malformed payload will not improve on retry.
    return NextResponse.json({ status: "ignored" });
  }

  try {
    const outcome = await handleInboundEmail(db, parsed.data, deps);
    if (outcome.status === "in_flight") {
      return NextResponse.json(
        { status: outcome.status },
        { status: 503, headers: { "Retry-After": "120" } },
      );
    }
    return NextResponse.json({ status: outcome.status });
  } catch (error) {
    reportHandledErrorServer(error, {
      area: "emailIn.file",
      context: { messageId: parsed.data.MessageID },
    });
    return NextResponse.json({ error: "Could not file the email" }, { status: 500 });
  }
}
