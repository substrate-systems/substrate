import { NextResponse } from "next/server";
import { enrolAuthenticatorApp, removeAuthenticatorApp } from "@/lib/exomem-hosted/authenticator-app";
import { signInFactorSettings, totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/app: starts an authenticator-app enrolment. Answers `{success,
 * authenticatorId, uri: "otpauth://...", secretText, expiresAt, requestId}`; the page draws the QR
 * code from `uri`. The app counts as a factor only after the confirm route.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.app_enrol", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    return json(await enrolAuthenticatorApp(actor, signInFactorSettings(), totpSeedKeyRing()), requestId);
  });
}

/**
 * DELETE /api/exomem/access/factors/app: removes the authenticator app; a confirmed one needs a
 * factor check within 15 minutes, an unconfirmed one is cancelled without it.
 */
export async function DELETE(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.app_remove", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    await removeAuthenticatorApp(actor, signInFactorSettings());
    return json({}, requestId);
  });
}
