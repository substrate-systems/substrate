import { NextResponse } from "next/server";
import { keysSideRecords } from "@/lib/exomem-hosted/ceremony-proof";
import { changeCodeKeysFromHome, readCodeKeyInput } from "@/lib/exomem-hosted/code-keys";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { signInFactorSettingsFor } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The keys side's lock records come from ceremony-proof.ts; sign-in-factors.ts owns the factor rules.

/**
 * POST /api/exomem/access/factors/code-keys: adds a code key the client derived. Body `{key:
 * {kind, version, publicKey}}`. Answers `{success, codeKeyIds, requestId}`. Needs a factor check
 * within 15 minutes, or a mailbox proof on an account without a factor.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.code_key_add", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    const { key } = await readFactorBody(request, ["key"]);
    const change = { op: "add" as const, key: readCodeKeyInput(key) };
    return json(await changeCodeKeysFromHome(actor, change, { factorsOn: signInFactorSettingsFor(actor.tenantId).factorsOn, records: keysSideRecords }), requestId);
  });
}

/**
 * PUT /api/exomem/access/factors/code-keys: replaces the code keys of the given kinds. Body
 * `{codeKeys: [{kind, version, publicKey}]}`. Answers `{success, codeKeyIds, requestId}`.
 */
export async function PUT(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.code_key_replace", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    const { codeKeys } = await readFactorBody(request, ["codeKeys"]);
    if (!Array.isArray(codeKeys) || codeKeys.length === 0 || codeKeys.length > 4) throw exomemErrors.invalidRequest();
    const change = { op: "replace" as const, keys: codeKeys.map(readCodeKeyInput) };
    return json(await changeCodeKeysFromHome(actor, change, { factorsOn: signInFactorSettingsFor(actor.tenantId).factorsOn, records: keysSideRecords }), requestId);
  });
}
