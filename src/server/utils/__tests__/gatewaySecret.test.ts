import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { checkGatewaySecret } from "../gatewaySecret";

const request = (secret?: string) =>
  new NextRequest("http://localhost/api/matrix-gateway/room-outbox", {
    headers: secret === undefined ? {} : { "X-Gateway-Secret": secret },
  });

describe("checkGatewaySecret", () => {
  beforeEach(() => {
    vi.stubEnv("GATEWAY_SECRET", "s3cret");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("lets the right secret through", () => {
    expect(checkGatewaySecret(request("s3cret"), "test")).toBeNull();
  });

  it.each([undefined, "", "wrong!", "s3cre", "s3cret-and-more"])("refuses %s with a 401", (secret) => {
    expect(checkGatewaySecret(request(secret), "test")?.status).toBe(401);
  });

  it("refuses everything when no secret is configured", () => {
    vi.stubEnv("GATEWAY_SECRET", undefined);
    vi.stubEnv("WHATSAPP_GATEWAY_SECRET", undefined);
    expect(checkGatewaySecret(request("s3cret"), "test")?.status).toBe(500);
  });
});
