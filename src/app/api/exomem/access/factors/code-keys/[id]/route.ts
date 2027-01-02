import { NextResponse } from "next/server";
import { keysSideRecords } from "@/lib/exomem-hosted/ceremony-proof";
import { changeCodeKeysFromHome } from "@/lib/exomem-hosted/code-keys";
import { signInFactorSettingsFor } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, uuidValue } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * DELETE /api/exomem/access/factors/code-keys/{id}: revokes a code key; the last recovery code
 * key cannot go while a factor exists (409 CODE_KEY_CHANGE_REFUSED).
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  return factorRoute(request, "factors.code_key_revoke", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    const change = { op: "revoke" as const, codeKeyId: uuidValue((await params).id) };
    await changeCodeKeysFromHome(actor, change, { factorsOn: signInFactorSettingsFor(actor.tenantId).factorsOn, records: keysSideRecords });
    return json({}, requestId);
  });
}
