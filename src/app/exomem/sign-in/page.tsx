import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { findExomemSessionByDigest } from "@/lib/exomem-hosted/db";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import { renamedValue, SESSION_COOKIE } from "@/lib/exomem-hosted/renamed-cookies";
import { marketplaceReviewerAccessEnabled } from "@/lib/exomem-hosted/reviewer-access";
import {
  SIGN_IN_RETURN_PAGE_COOKIE,
  signInReturnFromPageValue,
} from "@/lib/exomem-hosted/sign-in-return-cookie";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { passkeyAvailability } from "../_factors/availability";
import SignInClient from "./sign-in-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Sign in to Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function SignInPage() {
  const cookieStore = await cookies();
  const value = renamedValue(SESSION_COOKIE, (name) => cookieStore.get(name)?.value) ?? undefined;
  const digest = value ? tokenDigest(value) : null;
  let existingSessionDestination: "/exomem/home" | null = null;
  let existing = false;
  if (digest) {
    try {
      existing = !!(await findExomemSessionByDigest(digest));
    } catch {
      // A failed optional lookup still shows the form: the person can sign in again.
    }
  }
  if (existing) {
    // A signed-in browser that arrived with a download return goes straight to the file:
    // the return lives in the server-scoped cookies, never the page's address. The cookies
    // end where the return leads (cloud-media-download.ts); a page render cannot expire
    // them itself.
    const download = signInReturnFromPageValue(cookieStore.get(SIGN_IN_RETURN_PAGE_COOKIE)?.value);
    if (download !== null) redirect(download);
    existingSessionDestination = "/exomem/home";
  }
  return (
    <SignInClient
      existingSessionDestination={existingSessionDestination}
      reviewerEnabled={marketplaceReviewerAccessEnabled()}
      statusPageUrl={statusPageUrl()}
      passkeys={passkeyAvailability()}
    />
  );
}
