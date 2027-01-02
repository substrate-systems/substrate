import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { readCodeKeyInput } from "@/lib/exomem-hosted/code-keys";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { recoveryFinished } from "@/lib/exomem-hosted/second-step-routes";
import { signInFactorSettingsFor, totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody, stringField, uuidValue } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { confirmAuthenticatorApp } from "@/lib/exomem-hosted/sign-in-factors";
import { proofField } from "@/lib/exomem-hosted/tenant-lock-route-input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/app/confirm: confirms the enrolment with a code from the app.
 * Body `{code, authenticatorId, recoveryCodeKey?, proof?}` (as the passkey route); under the
 * tenant lock an owner's confirm needs the cell's `addApp` proof over `authenticatorId`. Answers `{success,
 * requestId}`; from a recovery session, `{success, status: "recovered", destination, requestId}`
 * with the owner cookies.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.app_confirm", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    const body = await readFactorBody(request, [
      "code",
      "authenticatorId",
      "recoveryCodeKey",
      "proof",
    ]);
    const code = normalizeSignInCode(stringField(body, "code") ?? "");
    if (!code) throw exomemErrors.invalidRequest();
    const confirmed = await confirmAuthenticatorApp(
      actor,
      {
        code,
        authenticatorId: uuidValue(body.authenticatorId),
        recoveryCodeKey:
          body.recoveryCodeKey == null ? null : readCodeKeyInput(body.recoveryCodeKey),
        proof: body.proof == null ? null : proofField(body.proof),
      },
      signInFactorSettingsFor(actor.tenantId),
      totpSeedKeyRing()
    );
    if (confirmed.ownerSession) return recoveryFinished(request, requestId, {}, confirmed.ownerSession);
    return json({}, requestId);
  });
}
