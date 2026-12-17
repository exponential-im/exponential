import { type NextRequest, NextResponse } from "next/server";
import { db } from "~/server/db";
import { listAssistantRooms } from "~/server/services/matrixRoomRelay/assistantLink";
import { checkGatewaySecret } from "~/server/utils/gatewaySecret";

/**
 * GET /api/matrix-gateway/assistant-rooms — Matrix room relay (ADR-0094).
 *
 * The rooms with an active Assistant link: the gateway stays in and acts in
 * a multi-user room only while it is on this list, and leaves any other.
 * Authenticated by the shared gateway secret (`X-Gateway-Secret`).
 *
 * Response: { rooms: [{ roomId, workspaceId, projectId }] }
 */
export async function GET(request: NextRequest) {
  const denied = checkGatewaySecret(request, "matrix-assistant-rooms");
  if (denied) return denied;
  try {
    return NextResponse.json({ rooms: await listAssistantRooms(db) });
  } catch (error) {
    console.error("[matrix-assistant-rooms] GET error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
