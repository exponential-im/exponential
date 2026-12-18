/**
 * Proof that the person finishing a GitHub App install may use that
 * installation.
 *
 * GitHub sends the browser back to our callback with an `installation_id` in
 * the query string. On its own that id proves nothing: anyone can type one.
 * Two checks make it trustworthy:
 *
 * 1. The install was started here, by this user, in this browser. The start
 *    route puts a random nonce in the `state` it sends to GitHub and in an
 *    httpOnly cookie; the callback requires the two to match.
 * 2. GitHub itself says this person can reach the installation. The callback
 *    takes the person through GitHub's OAuth step for the GitHub App and asks
 *    `GET /user/installations` with the resulting token. The token is used for
 *    that one question and then dropped.
 */
import { newOAuthState, statesMatch } from "./identityClaim";

/** Short-lived, httpOnly cookie that binds an install to the browser that started it. */
export const GITHUB_INSTALL_COOKIE = "gh_install_pending";
export const GITHUB_INSTALL_COOKIE_PATH = "/api/auth/github";
export const GITHUB_INSTALL_CALLBACK_PATH = "/api/auth/github/callback";
export const GITHUB_INSTALL_COOKIE_MAX_AGE_SECONDS = 15 * 60;

export interface PendingInstall {
  /** Random value also carried in the `state` sent to GitHub. */
  nonce: string;
  /** The user who started the install; the callback must find the same user signed in. */
  userId: string;
  /**
   * Set when the callback sends the person on to GitHub's OAuth step, since
   * GitHub's redirect back from that step carries no `installation_id`.
   */
  installationId?: string;
  setupAction?: "install" | "update";
}

export const newInstallNonce = newOAuthState;

export function encodePendingInstall(pending: PendingInstall): string {
  return Buffer.from(JSON.stringify(pending)).toString("base64url");
}

export function decodePendingInstall(raw: string | undefined): PendingInstall | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString()) as Partial<PendingInstall>;
    if (
      typeof parsed.nonce !== "string" ||
      !parsed.nonce ||
      typeof parsed.userId !== "string" ||
      !parsed.userId
    ) {
      return null;
    }
    return {
      nonce: parsed.nonce,
      userId: parsed.userId,
      installationId: isInstallationId(parsed.installationId) ? parsed.installationId : undefined,
      setupAction:
        parsed.setupAction === "install" || parsed.setupAction === "update"
          ? parsed.setupAction
          : undefined,
    };
  } catch {
    return null;
  }
}

/** GitHub installation ids are positive integers. */
export function isInstallationId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
}

/** The nonce the start route put in the install `state`, or null. */
export function nonceFromInstallState(state: string | null | undefined): string | null {
  if (!state) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(state, "base64").toString());
    const nonce = (parsed as { nonce?: unknown } | null)?.nonce;
    return typeof nonce === "string" && nonce ? nonce : null;
  } catch {
    return null;
  }
}

/**
 * Whether the callback's `state` belongs to the install this browser started,
 * and the signed-in user is the one who started it.
 */
export function installStateMatches(
  pending: PendingInstall | null,
  state: string | null | undefined,
  sessionUserId: string,
): pending is PendingInstall {
  if (!pending || pending.userId !== sessionUserId) return false;
  return statesMatch(pending.nonce, nonceFromInstallState(state));
}

/**
 * The GitHub App's own OAuth client. `GET /user/installations` only answers a
 * token issued for the GitHub App, so a separate OAuth App does not work here.
 * `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` are used when the dedicated
 * variables are not set, which is right when they hold the GitHub App's client.
 */
export function getGithubAppOAuthClient(): { clientId: string; clientSecret: string } | null {
  // The pair is chosen together, and an empty value counts as not set.
  const appId = process.env.GITHUB_APP_CLIENT_ID;
  const appSecret = process.env.GITHUB_APP_CLIENT_SECRET;
  if (appId && appSecret) return { clientId: appId, clientSecret: appSecret };
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function buildInstallAuthorizeUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("state", opts.state);
  url.searchParams.set("allow_signup", "false");
  return url.toString();
}

const INSTALLATIONS_PER_PAGE = 100;

/**
 * Exchange the OAuth `code` and ask GitHub whether its owner can reach the
 * installation. False on any refusal or failure: the caller must not go on.
 * The token is not returned or stored.
 *
 * `redirectUri` must be the one the code was issued for; leave it out when
 * GitHub issued the code as part of the install itself.
 */
export async function userCanAccessInstallation(opts: {
  code: string;
  installationId: string;
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const doFetch = opts.fetchImpl ?? fetch;
  if (!isInstallationId(opts.installationId)) return false;

  const tokenResponse = await doFetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      code: opts.code,
      ...(opts.redirectUri ? { redirect_uri: opts.redirectUri } : {}),
    }),
  });
  if (!tokenResponse.ok) return false;
  const token = (await tokenResponse.json()) as { access_token?: unknown };
  if (typeof token.access_token !== "string" || !token.access_token) return false;

  // Every page: a refusal must mean GitHub did not list it, not that we stopped
  // looking. A short page is the last one.
  for (let page = 1; ; page += 1) {
    const response = await doFetch(
      `https://api.github.com/user/installations?per_page=${INSTALLATIONS_PER_PAGE}&page=${page}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token.access_token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!response.ok) return false;
    const body = (await response.json()) as { installations?: unknown };
    const installations = Array.isArray(body.installations) ? body.installations : [];
    if (
      installations.some(
        (installation) => String((installation as { id?: unknown } | null)?.id) === opts.installationId,
      )
    ) {
      return true;
    }
    if (installations.length < INSTALLATIONS_PER_PAGE) return false;
  }
}
