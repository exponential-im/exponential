import { after, type NextRequest, NextResponse } from "next/server";
import { db } from "~/server/db";
import { triggerDispatch } from "~/server/services/agentRuns/dispatch";
import { acceptRoomMention, roomMentionSchema } from "~/server/services/matrixRoomRelay/acceptMention";
import { checkGatewaySecret } from "~/server/utils/gatewaySecret";

/**
 * POST /api/matrix-gateway/room-mentions — Matrix room relay (ADR-0094).
 *
 * The gateway sends one `@zoe` mention from a multi-user room. The app makes
 * (or finds) the Room Action and queues the run; a further mention in the
 * thread continues the work. The answer comes back
 * through /api/matrix-gateway/room-outbox. Authenticated by the shared
 * gateway secret (`X-Gateway-Secret`).
 *
 * Body: { roomId, eventId, threadRootEventId?, senderMxid, senderName?, body }
 * Response: a `RoomMentionResult` — `{ status, … }`.
 */
export async function POST(request: NextRequest) {
  const denied = checkGatewaySecret(request, "matrix-room-mentions");
  if (denied) return denied;

  const parsed = roomMentionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
      { status: 400 },
    );
  }

  try {
    const result = await acceptRoomMention(db, parsed.data);
    if (result.status === "queued" && result.dispatchHosted) {
      after(() => triggerDispatch());
    }
    return NextResponse.json(result);
  } catch (error) {
    console.error("[matrix-room-mentions] POST error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
