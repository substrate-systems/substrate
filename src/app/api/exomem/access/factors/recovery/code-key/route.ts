import { NextResponse } from "next/server";
import { proveCodeKeyInRecoverySession } from "@/lib/exomem-hosted/recovery";
import { resolveRecoveryActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { codeKeySignaturesField, factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/recovery/code-key: proves a code in a recovery session. Body
 * `{challenge, signatures: [{codeKeyId, signature}]}`, one signature per active code key. Adds
 * `code_key` to the session's methods, which factor enrolment then accepts.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.recovery_code_key", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveRecoveryActor(request, { mutation: true });
    const body = await readFactorBody(request, ["challenge", "signatures"]);
    await proveCodeKeyInRecoverySession(actor, {
      challenge: stringField(body, "challenge")!,
      signatures: codeKeySignaturesField(body),
    });
    return json({}, requestId);
  });
}
