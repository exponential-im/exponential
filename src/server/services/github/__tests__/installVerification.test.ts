/**
 * The GitHub App install callback's security edges: an install must have been
 * started by this user in this browser, and GitHub must confirm that the
 * person can reach the installation before anything is written.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildInstallAuthorizeUrl,
  decodePendingInstall,
  encodePendingInstall,
  getGithubAppOAuthClient,
  installStateMatches,
  isInstallationId,
  nonceFromInstallState,
  userCanAccessInstallation,
} from "../installVerification";

const stateWith = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 401, json: async () => body } as unknown as Response;
}

describe("install state", () => {
  const pending = { nonce: "n".repeat(64), userId: "user-1" };

  it("matches when the cookie's nonce is the one in the state", () => {
    expect(installStateMatches(pending, stateWith({ nonce: pending.nonce }), "user-1")).toBe(true);
  });

  it.each([
    ["no cookie", null, stateWith({ nonce: pending.nonce }), "user-1"],
    ["no state", pending, undefined, "user-1"],
    ["a state with no nonce", pending, stateWith({ workspaceId: "ws-1" }), "user-1"],
    ["another nonce", pending, stateWith({ nonce: "x".repeat(64) }), "user-1"],
    ["a state that is not JSON", pending, "not-base64-json", "user-1"],
    ["another signed-in user", pending, stateWith({ nonce: pending.nonce }), "user-2"],
  ])("refuses %s", (_name, cookie, state, userId) => {
    expect(installStateMatches(cookie, state, userId)).toBe(false);
  });

  it("reads the nonce from the state and nothing else", () => {
    expect(nonceFromInstallState(stateWith({ nonce: "abc" }))).toBe("abc");
    expect(nonceFromInstallState(stateWith({ nonce: 5 }))).toBeNull();
    expect(nonceFromInstallState(null)).toBeNull();
  });
});

describe("pending install cookie", () => {
  it("round-trips", () => {
    const pending = { nonce: "abc", userId: "user-1", installationId: "123", setupAction: "update" as const };
    expect(decodePendingInstall(encodePendingInstall(pending))).toEqual(pending);
  });

  it("drops an installation id that is not a positive integer", () => {
    const raw = encodePendingInstall({ nonce: "abc", userId: "user-1", installationId: "12; DROP" });
    expect(decodePendingInstall(raw)?.installationId).toBeUndefined();
  });

  it.each([[undefined], ["garbage"], [encodePendingInstall({ nonce: "", userId: "user-1" })]])(
    "is null for %s",
    (raw) => {
      expect(decodePendingInstall(raw)).toBeNull();
    },
  );
});

describe("isInstallationId", () => {
  it.each([["1"], ["48291734"]])("accepts %s", (value) => {
    expect(isInstallationId(value)).toBe(true);
  });
  it.each([[""], ["0"], ["-1"], ["1.5"], ["12abc"], [undefined], [12]])("refuses %s", (value) => {
    expect(isInstallationId(value)).toBe(false);
  });
});

describe("getGithubAppOAuthClient", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is null when no client is set", () => {
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "");
    vi.stubEnv("GITHUB_CLIENT_ID", "");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "");
    expect(getGithubAppOAuthClient()).toBeNull();
  });

  it("prefers the GitHub App's own client", () => {
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "app-id");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "app-secret");
    vi.stubEnv("GITHUB_CLIENT_ID", "other-id");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "other-secret");
    expect(getGithubAppOAuthClient()).toEqual({ clientId: "app-id", clientSecret: "app-secret" });
  });
});

describe("getGithubAppOAuthClient fallback", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses the other client when the GitHub App's is left empty", () => {
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "");
    vi.stubEnv("GITHUB_CLIENT_ID", "other-id");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "other-secret");
    expect(getGithubAppOAuthClient()).toEqual({ clientId: "other-id", clientSecret: "other-secret" });
  });
});

describe("buildInstallAuthorizeUrl", () => {
  it("carries the client, the callback and the state", () => {
    const url = new URL(
      buildInstallAuthorizeUrl({ clientId: "cid", redirectUri: "https://app.test/cb", state: "s" }),
    );
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.test/cb");
    expect(url.searchParams.get("state")).toBe("s");
  });
});

describe("userCanAccessInstallation", () => {
  const base = { code: "code", clientId: "cid", clientSecret: "secret" };

  function githubWith(installationIds: number[][]) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/login/oauth/access_token")) return jsonResponse({ access_token: "user-token" });
      const page = Number(new URL(url).searchParams.get("page"));
      const ids = installationIds[page - 1] ?? [];
      return jsonResponse({ installations: ids.map((id) => ({ id })) });
    }) as unknown as typeof fetch;
  }

  it("is true when GitHub lists the installation for the user", async () => {
    const fetchImpl = githubWith([[11, 22]]);
    expect(await userCanAccessInstallation({ ...base, installationId: "22", fetchImpl })).toBe(true);
  });

  it("is false when the user cannot reach the installation", async () => {
    const fetchImpl = githubWith([[11, 22]]);
    expect(await userCanAccessInstallation({ ...base, installationId: "33", fetchImpl })).toBe(false);
  });

  it("looks past the first page", async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => i + 1);
    const fetchImpl = githubWith([firstPage, [500]]);
    expect(await userCanAccessInstallation({ ...base, installationId: "500", fetchImpl })).toBe(true);
  });

  it("looks past the tenth page", async () => {
    const fullPage = (n: number) => Array.from({ length: 100 }, (_, i) => n * 1000 + i + 1);
    const fetchImpl = githubWith([...Array.from({ length: 11 }, (_, n) => fullPage(n)), [99999]]);
    expect(await userCanAccessInstallation({ ...base, installationId: "99999", fetchImpl })).toBe(true);
  });

  it("is false when the code is refused", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: "bad_verification_code" })) as unknown as typeof fetch;
    expect(await userCanAccessInstallation({ ...base, installationId: "22", fetchImpl })).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is false when GitHub refuses the installation list", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("access_token")
        ? jsonResponse({ access_token: "user-token" })
        : jsonResponse({}, false),
    ) as unknown as typeof fetch;
    expect(await userCanAccessInstallation({ ...base, installationId: "22", fetchImpl })).toBe(false);
  });

  it("never calls GitHub for an id that is not a number", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    expect(await userCanAccessInstallation({ ...base, installationId: "22/../1", fetchImpl })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends the redirect_uri only when one is given", async () => {
    const fetchImpl = githubWith([[22]]);
    await userCanAccessInstallation({ ...base, installationId: "22", fetchImpl });
    await userCanAccessInstallation({ ...base, installationId: "22", redirectUri: "https://app.test/cb", fetchImpl });
    const bodies = vi
      .mocked(fetchImpl)
      .mock.calls.filter(([input]) => String(input).includes("access_token"))
      .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
    expect(bodies[0]).not.toHaveProperty("redirect_uri");
    expect(bodies[1]).toHaveProperty("redirect_uri", "https://app.test/cb");
  });
});
