"use client";

import { useEffect, useState } from "react";

/**
 * Who is reading a marketing page, found out in the browser.
 *
 * The marketing pages are static so the CDN can serve them: a server-side
 * `auth()` call would make Next.js render them again on every request. So
 * they render for a signed-out visitor, and this hook asks the session
 * endpoint once the page is loaded. Sessions are JWTs, so the endpoint only
 * decodes a cookie.
 *
 * `status` is "loading" until the answer arrives. Render the signed-out
 * version while loading: it is what crawlers and most visitors should see.
 */
export type SignedInState =
  | { status: "loading"; userId?: undefined }
  | { status: "signed-out"; userId?: undefined }
  | { status: "signed-in"; userId: string };

// One request per page load, shared by every component that asks.
let sessionRequest: Promise<SignedInState> | null = null;

function fetchSignedInState(): Promise<SignedInState> {
  sessionRequest ??= fetch("/api/auth/session", { credentials: "same-origin" })
    .then((res) => (res.ok ? (res.json() as Promise<unknown>) : null))
    .then((body): SignedInState => {
      const userId = (body as { user?: { id?: unknown } } | null)?.user?.id;
      return typeof userId === "string" && userId.length > 0
        ? { status: "signed-in", userId }
        : { status: "signed-out" };
    })
    .catch((): SignedInState => {
      // Let a later mount try again rather than caching the failure.
      sessionRequest = null;
      return { status: "signed-out" };
    });
  return sessionRequest;
}

export function useSignedInUser(enabled = true): SignedInState {
  const [state, setState] = useState<SignedInState>(
    enabled ? { status: "loading" } : { status: "signed-out" },
  );

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void fetchSignedInState().then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return state;
}
