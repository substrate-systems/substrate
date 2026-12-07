import { NextResponse } from "next/server";
import { NO_KEYS_SIDE_RECORDS } from "@/lib/exomem-hosted/ceremony-proof";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { startSignInReset } from "@/lib/exomem-hosted/sign-in-reset";
import { signInDeviceCookieFromRequest } from "@/lib/exomem-hosted/sign-in-device";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The keys side's records (its lock state) do not exist in this repository yet: see sign-in-factors.ts.
const records = NO_KEYS_SIDE_RECORDS;

/**
 * POST /api/exomem/access/reset: starts the seven-day sign-in reset of the pending sign-in's
 * account. Answers `{success, reset: {requestedAt, dueAt}, requestId}`; 404 with the setting
 * off, 409 with nothing to reset, a wait already running or a block standing, 423 while the
 * account's lock is on or its records are unwired.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.start", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const reset = await startSignInReset({
      pendingDigest: digest,
      deviceCookie: signInDeviceCookieFromRequest(request),
      settings: signInFactorSettings(),
      records,
    });
    return json({ reset: { requestedAt: reset.requestedAt, dueAt: reset.dueAt } }, requestId);
  });
}
