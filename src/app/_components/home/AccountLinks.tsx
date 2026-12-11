"use client";

import Link from "next/link";
import { CTAButton } from "./shared/CTAButton";
import { useSignedInUser } from "./useSignedInUser";

interface AccountLinksProps {
  /** `desktop`: the header's pill. `mobile`: links inside the slide-in menu. */
  variant: "desktop" | "mobile";
  /** Class for the plain text links ("Log in", and the mobile menu's links). */
  linkClassName: string;
  /**
   * Look up the session in the browser. The home page passes false: the
   * middleware already sends signed-in visitors to /home, so the answer
   * there would always be "signed out" and the request would be wasted.
   */
  detectSignedIn: boolean;
}

/**
 * "Log in" and "Get started" for visitors, "Open app" for signed-in people.
 * A client component so the marketing pages around it can stay static: they
 * render the signed-out links, and this swaps them once the session is known.
 */
export function AccountLinks({
  variant,
  linkClassName,
  detectSignedIn,
}: AccountLinksProps) {
  const { status } = useSignedInUser(detectSignedIn);
  const isSignedIn = status === "signed-in";

  if (variant === "mobile") {
    return isSignedIn ? (
      <Link href="/home" className={linkClassName}>
        Open app
      </Link>
    ) : (
      <>
        <Link href="/signin" className={linkClassName}>
          Log in
        </Link>
        <Link href="/signin" className={linkClassName}>
          Get started
        </Link>
      </>
    );
  }

  return isSignedIn ? (
    <CTAButton href="/home" variant="pill">
      Open app
    </CTAButton>
  ) : (
    <>
      <Link
        href="/signin"
        className={`hidden sm:inline whitespace-nowrap ${linkClassName}`}
      >
        Log in
      </Link>
      <CTAButton href="/signin" variant="pill">
        Get started
      </CTAButton>
    </>
  );
}
