import { NextResponse } from "next/server";
import { cancelResetByToken, readResetForCancelPage } from "@/lib/exomem-hosted/sign-in-reset";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/exomem/access/reset/cancel?token=…: the cancel page's view — the reset's state and
 * times and which proofs the account still holds. Read-only: opening the link changes nothing.
 * 401 ACCESS_TOKEN_INVALID for a token no reset carries.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_read", { sameOrigin: false }, async (requestId) => {
    const token = new URL(request.url).searchParams.get("token");
    if (!token) throw exomemErrors.accessTokenInvalid();
    return json({ reset: await readResetForCancelPage(token) }, requestId);
  });
}

/**
 * POST /api/exomem/access/reset/cancel: the token's own cancel (decision 4) — it proves the
 * mailbox, no factor, so it starts no cool-down. Answers `{success, reset: "cancelled"|"ended",
 * requestId}`; a second use changes nothing.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token"]);
    const outcome = await cancelResetByToken(stringField(body, "token")!);
    return json({ reset: outcome }, requestId);
  });
}
