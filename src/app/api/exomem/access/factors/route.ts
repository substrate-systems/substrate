import { NextResponse } from "next/server";
import { keysSideRecords, readTenantLockOn } from "@/lib/exomem-hosted/ceremony-proof";
import { executeExomemSql } from "@/lib/exomem-hosted/db";
import { readSecurityCard } from "@/lib/exomem-hosted/security-card";
import { signInFactorSettingsFor } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The keys side's records (its lock state) do not exist in this repository yet: see sign-in-factors.ts.

/**
 * GET /api/exomem/access/factors: Home's security card, for an owner or a recovery session.
 * Answers `{success, tenantId, card: SecurityCard, factorsOn, resetAvailable, passkeysOffered,
 * webauthn, lockOn, requestId}`. `webauthn` is `{rpId, userHandle}` for the browser's signal
 * calls, or null while passkeys are not offered here or the account never held one.
 * `resetAvailable` is the loss warning's "a reset can clear them": the setting on, the records
 * wired, the lock off. `lockOn` lets the reset card say that a waiting reset can't finish.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.read", { sameOrigin: false }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: false });
    const settings = signInFactorSettingsFor(actor.tenantId);
    const { card, webauthnUserHandle } = await readSecurityCard(actor);
    const webauthn =
      settings.passkeysOffered && settings.rpId && webauthnUserHandle ? { rpId: settings.rpId, userHandle: webauthnUserHandle } : null;
    const lockOn = await readTenantLockOn(executeExomemSql, actor.tenantId);
    const resetAvailable = settings.resetOn && keysSideRecords.wired && !lockOn;
    return json(
      { tenantId: actor.tenantId, card, factorsOn: settings.factorsOn, resetAvailable, passkeysOffered: settings.passkeysOffered, webauthn, lockOn },
      requestId
    );
  });
}
