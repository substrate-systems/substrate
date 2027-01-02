import { NextResponse } from "next/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { signInWithPasskey } from "@/lib/exomem-hosted/passkeys";
import {
  applyRecordedBrowserCookie,
  signingInBrowser,
} from "@/lib/exomem-hosted/recorded-browsers";
import { destinationFor } from "@/lib/exomem-hosted/second-step-routes";
import { applySessionCookies, clearMagicLinkChallengeCookie } from "@/lib/exomem-hosted/sessions";
import { applySignInDeviceCookie } from "@/lib/exomem-hosted/sign-in-device";
import { pendingSignInReturn } from "@/lib/exomem-hosted/sign-in-return-cookie";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import {
  credentialField,
  factorRoute,
  json,
  readFactorBody,
  stringField,
} from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/passkey: a passkey sign-in on its own, with user verification.
 * Body `{response, formNonce?}`. Answers `{success, status: "accepted", destination, requestId}`
 * and sets the session and device cookies.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "passkey.sign_in", { sameOrigin: true }, async (requestId) => {
    const settings = signInFactorSettings();
    if (!settings.passkeySignIn) throw exomemErrors.notFound();
    const body = await readFactorBody(request, ["response", "formNonce"]);
    const formNonce = stringField(body, "formNonce", { optional: true });
    const session = await signInWithPasskey(
      credentialField<AuthenticationResponseJSON>(body),
      settings,
      signingInBrowser(request)
    );
    const signInReturn = pendingSignInReturn(request);
    const response = json(
      {
        status: "accepted",
        destination: signInReturn.destination(await destinationFor(request, formNonce)),
      },
      requestId
    );
    signInReturn.clear(response);
    await applySessionCookies(response, session, request);
    applyRecordedBrowserCookie(response, request);
    clearMagicLinkChallengeCookie(response, request);
    applySignInDeviceCookie(response, session.tenantId);
    return response;
  });
}
