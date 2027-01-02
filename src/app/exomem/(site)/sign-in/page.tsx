import type { Metadata } from "next";
import { cookies } from "next/headers";
import { findExomemSessionByDigest } from "@/lib/exomem-hosted/db";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import { renamedValue, SESSION_COOKIE } from "@/lib/exomem-hosted/renamed-cookies";
import { marketplaceReviewerAccessEnabled } from "@/lib/exomem-hosted/reviewer-access";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { passkeyAvailability } from "../../_factors/availability";
import SignInClient from "./sign-in-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Sign in to Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ passkey?: string | string[] }>;
}) {
  const cookieStore = await cookies();
  const value = renamedValue(SESSION_COOKIE, (name) => cookieStore.get(name)?.value) ?? undefined;
  const digest = value ? tokenDigest(value) : null;
  let existingSessionDestination: "/exomem/home" | null = null;
  if (digest) {
    try {
      if (await findExomemSessionByDigest(digest)) existingSessionDestination = "/exomem/home";
    } catch {
      // A failed optional lookup still shows the form: the person can sign in again.
    }
  }
  return (
    <SignInClient
      existingSessionDestination={existingSessionDestination}
      reviewerEnabled={marketplaceReviewerAccessEnabled()}
      statusPageUrl={statusPageUrl()}
      passkeys={passkeyAvailability((await searchParams).passkey === "trial")}
    />
  );
}
