import { timingSafeEqual } from "node:crypto";
import { type NextRequest, NextResponse } from "next/server";
import { headers } from "next/headers";
import { aiConfiguredOrSkip } from "~/server/services/ai/requireAi";

import { db } from "~/server/db";
import { ingestPendingEmailAttachments } from "~/server/services/emailIn/attachmentIngest";
import { reportHandledErrorServer } from "~/server/utils/reportHandledErrorServer";

// A few attachments per run, each a download, an extraction and embedding calls.
export const maxDuration = 300;

/**
 * Cron endpoint: extract and embed the attachments Email-in filed (D-0112).
 * The webhook leaves each at `pending`; this run picks up a few, oldest first,
 * so attachment text becomes searchable within minutes. Registered in
 * vercel.json.
 */
export async function GET(_request: NextRequest) {
  try {
    const headersList = await headers();
    const authHeader = headersList.get("authorization");
    const cronSecret = process.env.CRON_SECRET;

    // Fail closed: a missing CRON_SECRET must not open this to the world.
    if (!cronSecret) {
      console.error(
        "[Cron] ingest-email-attachments: CRON_SECRET is not configured — refusing to run",
      );
      return NextResponse.json(
        { error: "CRON_SECRET is not configured" },
        { status: 503 },
      );
    }
    const expected = Buffer.from(`Bearer ${cronSecret}`);
    const provided = Buffer.from(authHeader ?? "");
    if (
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    ) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!aiConfiguredOrSkip("openai", "cron ingest-email-attachments")) {
      return NextResponse.json({ success: true, skipped: "ai-not-configured" });
    }

    const result = await ingestPendingEmailAttachments(db);
    if (result.checked > 0) {
      console.log("[Cron] ingest-email-attachments:", result);
    }

    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    reportHandledErrorServer(error, { area: "cron.ingest-email-attachments" });
    console.error("[Cron] ingest-email-attachments failed:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 },
    );
  }
}
