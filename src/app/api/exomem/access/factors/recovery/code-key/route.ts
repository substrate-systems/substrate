import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { proveCodeKeyInRecoverySession } from "@/lib/exomem-hosted/recovery";
import { resolveRecoveryActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody, stringField, uuidValue } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// An Ed25519 signature: 64 bytes as unpadded base64url.
const SIGNATURE_SHAPE = /^[A-Za-z0-9_-]{86}$/;

/**
 * POST /api/exomem/access/factors/recovery/code-key: proves a code in a recovery session. Body
 * `{challenge, codeKeyId, signature}`. Adds the code key to the session's methods, which factor
 * enrolment then accepts.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.recovery_code_key", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveRecoveryActor(request, { mutation: true });
    const body = await readFactorBody(request, ["challenge", "codeKeyId", "signature"]);
    const signature = stringField(body, "signature")!;
    if (!SIGNATURE_SHAPE.test(signature)) throw exomemErrors.invalidRequest();
    await proveCodeKeyInRecoverySession(actor, {
      challenge: stringField(body, "challenge")!,
      codeKeyId: uuidValue(body.codeKeyId),
      signature: Buffer.from(signature, "base64url"),
    });
    return json({}, requestId);
  });
}
