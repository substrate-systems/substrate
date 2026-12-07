import { NextResponse } from "next/server";
import { NO_KEYS_SIDE_RECORDS } from "@/lib/exomem-hosted/ceremony-proof";
import { executeExomemSql } from "@/lib/exomem-hosted/db";
import { readSecurityCard } from "@/lib/exomem-hosted/security-card";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The keys side's records (its lock state) do not exist in this repository yet: see sign-in-factors.ts.
const records = NO_KEYS_SIDE_RECORDS;

/**
 * GET /api/exomem/access/factors: Home's security card, for an owner or a recovery session.
 * Answers `{success, tenantId, card: SecurityCard, factorsOn, resetAvailable, passkeysOffered,
 * webauthn, requestId}`. `webauthn` is `{rpId, userHandle}` for the browser's signal calls, or
 * null while passkeys are not offered here or the account never held one. `resetAvailable` is
 * the loss warning's "a reset can clear them": the setting on, the records wired, the lock off.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.read", { sameOrigin: false }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: false });
    const settings = signInFactorSettings();
    const { card, webauthnUserHandle } = await readSecurityCard(actor);
    const webauthn =
      settings.passkeysOffered && settings.rpId && webauthnUserHandle ? { rpId: settings.rpId, userHandle: webauthnUserHandle } : null;
    const resetAvailable =
      settings.resetOn && records.wired && !(await records.lockOn(executeExomemSql, actor.tenantId));
    return json(
      { tenantId: actor.tenantId, card, factorsOn: settings.factorsOn, resetAvailable, passkeysOffered: settings.passkeysOffered, webauthn },
      requestId
    );
  });
}
