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

// Components that mount together (the header and a blog post's comments)
// share one request. The answer is not kept once it arrives: a later page,
// or the tab coming back into focus, asks again, so signing in or out in
// another tab shows up without a reload.
let inFlight: Promise<SignedInState> | null = null;

function fetchSignedInState(): Promise<SignedInState> {
  inFlight ??= fetch("/api/auth/session", { credentials: "same-origin" })
    .then((res) => (res.ok ? (res.json() as Promise<unknown>) : null))
    .then((body): SignedInState => {
      const userId = (body as { user?: { id?: unknown } } | null)?.user?.id;
      return typeof userId === "string" && userId.length > 0
        ? { status: "signed-in", userId }
        : { status: "signed-out" };
    })
    .catch((): SignedInState => ({ status: "signed-out" }))
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

export function useSignedInUser(enabled = true): SignedInState {
  const [state, setState] = useState<SignedInState>(
    enabled ? { status: "loading" } : { status: "signed-out" },
  );

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const refresh = () => {
      void fetchSignedInState().then((next) => {
        if (!cancelled) setState(next);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
    };
  }, [enabled]);

  return state;
}
