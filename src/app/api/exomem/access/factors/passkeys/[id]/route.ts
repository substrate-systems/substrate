import { NextResponse } from "next/server";
import { removePasskey, renamePasskey } from "@/lib/exomem-hosted/passkeys";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody, stringField, uuidValue } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** PATCH /api/exomem/access/factors/passkeys/{id}: renames a passkey. Body `{name}` (1-64 characters). */
export async function PATCH(request: Request, { params }: Context): Promise<NextResponse> {
  return factorRoute(request, "factors.passkey_rename", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    const id = uuidValue((await params).id);
    await renamePasskey(actor, id, stringField(await readFactorBody(request, ["name"]), "name")!);
    return json({}, requestId);
  });
}

/**
 * DELETE /api/exomem/access/factors/passkeys/{id}: revokes a passkey; needs a factor check
 * within 15 minutes (403 FACTOR_CHECK_REQUIRED).
 */
export async function DELETE(request: Request, { params }: Context): Promise<NextResponse> {
  return factorRoute(request, "factors.passkey_remove", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    await removePasskey(actor, uuidValue((await params).id), signInFactorSettings());
    return json({}, requestId);
  });
}
