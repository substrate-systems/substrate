import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { confirmAuthenticatorApp } from "@/lib/exomem-hosted/authenticator-app";
import { readCodeKeyInput } from "@/lib/exomem-hosted/code-keys";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { recoveryFinished } from "@/lib/exomem-hosted/second-step-routes";
import { signInFactorSettings, totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody, stringField, uuidValue } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/app/confirm: confirms the enrolment with a code from the app.
 * Body `{code, authenticatorId, recoveryCodeKey?}` (as the passkey route). Answers `{success,
 * requestId}`; from a recovery session, `{success, status: "recovered", destination, requestId}`
 * with the owner cookies.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.app_confirm", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    const body = await readFactorBody(request, ["code", "authenticatorId", "recoveryCodeKey"]);
    const code = normalizeSignInCode(stringField(body, "code") ?? "");
    if (!code) throw exomemErrors.invalidRequest();
    const confirmed = await confirmAuthenticatorApp(
      actor,
      { code, authenticatorId: uuidValue(body.authenticatorId), recoveryCodeKey: body.recoveryCodeKey == null ? null : readCodeKeyInput(body.recoveryCodeKey) },
      signInFactorSettings(),
      totpSeedKeyRing()
    );
    if (confirmed.ownerSession) return recoveryFinished(request, requestId, {}, confirmed.ownerSession);
    return json({}, requestId);
  });
}
