import { NextResponse } from "next/server";
import { enrolAuthenticatorApp } from "@/lib/exomem-hosted/authenticator-app";
import { signInFactorSettingsFor, totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorRemoval } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { removeAuthenticatorApp } from "@/lib/exomem-hosted/sign-in-factors";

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
    return json(await enrolAuthenticatorApp(actor, signInFactorSettingsFor(actor.tenantId), totpSeedKeyRing()), requestId);
  });
}

/**
 * DELETE /api/exomem/access/factors/app: removes the authenticator app. Optional body `{proof,
 * totpCode, nextTotpCode}`. A confirmed one needs, under the tenant lock, the cell's `removeApp`
 * ceremony proof and the app's code, otherwise a factor check within 15 minutes; an unconfirmed
 * one is cancelled without either.
 */
export async function DELETE(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.app_remove", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    await removeAuthenticatorApp(actor, await readFactorRemoval(request));
    return json({}, requestId);
  });
}
