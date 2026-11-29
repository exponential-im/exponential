import { timingSafeEqual } from "node:crypto";
import { type NextRequest, NextResponse } from "next/server";
import { headers } from "next/headers";
import { db } from "~/server/db";
import { TimeEntryService } from "~/server/services/timeEntry/TimeEntryService";
import { reportHandledErrorServer } from "~/server/utils/reportHandledErrorServer";

/**
 * Cron endpoint: auto-confirm Proposed time (ADR-0088).
 *
 * For each person who opted in (`User.timeAutoConfirm`), confirms the Daily
 * worklog entries an agent placed at high confidence and nobody has touched
 * for 48 hours. Hourly, so an entry is confirmed within an hour of becoming
 * due; the rule lives in `TimeEntryService.autoConfirmDue`.
 *
 * Call via: GET /api/cron/auto-confirm-time
 * Vercel cron, protected by CRON_SECRET.
 */
export async function GET(_request: NextRequest) {
  try {
    const headersList = await headers();
    const authHeader = headersList.get("authorization");
    const cronSecret = process.env.CRON_SECRET;

    // Fail closed: a missing CRON_SECRET must not open this route to anyone.
    if (!cronSecret) {
      console.error("[Cron] auto-confirm-time: CRON_SECRET is not configured — refusing to run");
      return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
    }
    const expected = Buffer.from(`Bearer ${cronSecret}`);
    const provided = Buffer.from(authHeader ?? "");
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const result = await new TimeEntryService(db).autoConfirmDue({ now: new Date() });
    console.log(`[Cron] auto-confirm-time: ${result.confirmed} entries for ${result.users} people`);
    if (result.failedUserIds.length > 0) {
      // The others were still confirmed; these retry next hour. Report so a
      // person whose entries fail every hour doesn't go unnoticed.
      reportHandledErrorServer(new Error("auto-confirm failed for some people"), {
        area: "cron.auto-confirm-time",
        kind: "partial",
        context: { failedUserIds: result.failedUserIds.join(",") },
      });
    }
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    reportHandledErrorServer(error, { area: "cron.auto-confirm-time" });
    console.error("[Cron] auto-confirm-time failed:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unknown error" },
      { status: 500 },
    );
  }
}
