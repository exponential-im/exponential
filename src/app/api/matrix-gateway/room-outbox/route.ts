import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "~/server/db";
import { acknowledgeRoomOutbox, readRoomOutbox, recordMissedFinals, recordUnclaimedNotices } from "~/server/services/matrixRoomRelay/outbox";
import { checkGatewaySecret } from "~/server/utils/gatewaySecret";

/**
 * /api/matrix-gateway/room-outbox — Matrix room relay (ADR-0094).
 *
 *   GET            -> { rows: [{ id, runId, actionId, roomId, threadRootEventId,
 *                                mentionEventId, kind, body, createdAt }] }
 *                     the unposted rows, oldest first
 *   POST { ids }   -> { acknowledged } marks rows as posted
 *
 * The gateway reads every 5 seconds and acknowledges each row after it posts
 * it. A read first writes the "app is not open" notices that fell due, and the
 * final rows the finish hook did not write. Authenticated by the shared gateway secret (`X-Gateway-Secret`).
 */
export async function GET(request: NextRequest) {
  const denied = checkGatewaySecret(request, "matrix-room-outbox");
  if (denied) return denied;
  try {
    // The 60-second "app is not open" notices fall due as the gateway reads.
    await recordUnclaimedNotices(db);
    await recordMissedFinals(db);
    const rows = await readRoomOutbox(db);
    return NextResponse.json({ rows });
  } catch (error) {
    console.error("[matrix-room-outbox] GET error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

const ackSchema = z.object({ ids: z.array(z.string().min(1)).min(1).max(200) });

export async function POST(request: NextRequest) {
  const denied = checkGatewaySecret(request, "matrix-room-outbox");
  if (denied) return denied;
  const parsed = ackSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "ids must be a list of 1 to 200 row ids" }, { status: 400 });
  }
  try {
    const acknowledged = await acknowledgeRoomOutbox(db, parsed.data.ids);
    return NextResponse.json({ acknowledged });
  } catch (error) {
    console.error("[matrix-room-outbox] POST error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
