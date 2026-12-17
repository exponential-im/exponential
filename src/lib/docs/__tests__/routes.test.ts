import { describe, expect, it } from "vitest";
import { inAppDocsPath, publicDocsPath } from "../routes";
import { isPublicPath } from "~/lib/publicRoutes";

describe("inAppDocsPath", () => {
  it.each([
    ["/docs", "/app-docs"],
    ["/docs/", "/app-docs/"],
    ["/docs/getting-started", "/app-docs/getting-started"],
    ["/docs/developers/mcp-and-sdk", "/app-docs/developers/mcp-and-sdk"],
  ])("rewrites %s to %s", (path, expected) => {
    expect(inAppDocsPath(path)).toBe(expected);
  });

  it.each(["/", "/docs-internal", "/doc", "/app-docs", "/w/x/docs"])("leaves %s alone", (path) => {
    expect(inAppDocsPath(path)).toBeNull();
  });
});

describe("publicDocsPath", () => {
  it.each([
    ["/app-docs", "/docs"],
    ["/app-docs/getting-started", "/docs/getting-started"],
  ])("sends %s back to %s", (path, expected) => {
    expect(publicDocsPath(path)).toBe(expected);
  });

  it.each(["/docs", "/app-docs-x", "/home"])("leaves %s alone", (path) => {
    expect(publicDocsPath(path)).toBeNull();
  });

  it("round-trips with inAppDocsPath", () => {
    const rewritten = inAppDocsPath("/docs/do/time-tracking");
    expect(rewritten).not.toBeNull();
    expect(publicDocsPath(rewritten!)).toBe("/docs/do/time-tracking");
  });
});

describe("the in-app copy is not a public route", () => {
  // A signed-out request must never render the app-shell docs; the middleware
  // redirects it to /docs, and the allowlist must not open it either.
  it("keeps /app-docs off the allowlist while /docs is on it", () => {
    expect(isPublicPath("/docs/getting-started")).toBe(true);
    expect(isPublicPath("/app-docs")).toBe(false);
    expect(isPublicPath("/app-docs/getting-started")).toBe(false);
  });
});
