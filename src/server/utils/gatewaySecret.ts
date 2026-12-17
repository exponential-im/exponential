import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

/** Constant-time comparison; `timingSafeEqual` throws on a length mismatch. */
function isSameSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The shared-secret check every gateway-to-app route makes: the header
 * `X-Gateway-Secret` must equal `GATEWAY_SECRET` (or the older
 * `WHATSAPP_GATEWAY_SECRET`). Returns the response to send when the request
 * is refused, or null when it may go on. Fails closed: with no secret
 * configured, every request is refused with a 500.
 */
export function checkGatewaySecret(request: NextRequest, logTag: string): NextResponse | null {
  const gatewaySecret = process.env.GATEWAY_SECRET ?? process.env.WHATSAPP_GATEWAY_SECRET;
  if (!gatewaySecret) {
    console.error(`[${logTag}] GATEWAY_SECRET not configured`);
    return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
  }
  const providedSecret = request.headers.get("X-Gateway-Secret");
  if (!providedSecret || !isSameSecret(providedSecret, gatewaySecret)) {
    console.warn(`[${logTag}] Invalid or missing gateway secret`);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
