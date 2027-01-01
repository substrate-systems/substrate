import { NextResponse } from "next/server";
import { accessErrorResponse, emitAccessEvent, newRequestId } from "@/lib/exomem-hosted/http";
import { setRecordedBrowserCookie, signingInBrowser } from "@/lib/exomem-hosted/recorded-browsers";
import {
  clearSessionCookies,
  resolveExomemSession,
  validateMutationRequest,
} from "@/lib/exomem-hosted/sessions";
import { signOutEverywhere } from "@/lib/exomem-hosted/sign-out-everywhere";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/sign-out-everywhere: ends every owner session of the account, this
 * browser's too. It takes no code and no factor, because it only takes access away.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const requestId = newRequestId();
  try {
    const session = await resolveExomemSession(request);
    validateMutationRequest(request, session);
    const { browserToken } = await signOutEverywhere(session, signingInBrowser(request));
    const response = NextResponse.json(
      { success: true, status: "signed_out", requestId },
      { status: 200, headers: { "cache-control": "no-store" } }
    );
    // The sign-in device cookie stays, unlike at an ordinary sign-out: the owner comes back here to
    // repair the account, and a stranger must not use up their tries at a code meanwhile.
    clearSessionCookies(response, request);
    setRecordedBrowserCookie(response, browserToken);
    emitAccessEvent({
      event: "access.sign_out_everywhere.succeeded",
      outcome: "succeeded",
      requestId,
      tenantId: session.tenantId,
    });
    return response;
  } catch (error) {
    return accessErrorResponse({ error, event: "access.request.denied", requestId });
  }
}
