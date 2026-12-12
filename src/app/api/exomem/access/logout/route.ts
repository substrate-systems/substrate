import { NextRequest, NextResponse } from "next/server";
import { ExomemHostedError } from "@/lib/exomem-hosted/errors";
import { accessErrorResponse, emitAccessEvent, newRequestId } from "@/lib/exomem-hosted/http";
import {
  clearSessionCookies,
  resolveExomemSession,
  revokeResolvedSession,
  validateMutationRequest,
  validateSameOrigin,
  type ExomemSessionContext,
} from "@/lib/exomem-hosted/sessions";
import { clearSignInDeviceCookie } from "@/lib/exomem-hosted/sign-in-device";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const requestId = newRequestId();
  try {
    let session: ExomemSessionContext | null = null;
    try {
      session = await resolveExomemSession(request);
      validateMutationRequest(request, session);
      await revokeResolvedSession(session);
    } catch (error) {
      // A session that no longer resolves — a recovery revoked it — must still let its browser
      // shed the dead cookies, or every owner-cookie read keeps hitting the dead path. The origin
      // check stays: a cross-site POST never earns the right to clear someone's cookies.
      if (!(error instanceof ExomemHostedError) || error.code !== "EXOMEM_SESSION_INVALID") {
        throw error;
      }
      validateSameOrigin(request);
    }
    const response = NextResponse.json(
      { success: true, status: "signed_out", requestId },
      { status: 200 }
    );
    clearSessionCookies(response, request);
    clearSignInDeviceCookie(response);
    emitAccessEvent({
      event: "access.logout.succeeded",
      outcome: "succeeded",
      requestId,
      tenantId: session?.tenantId,
    });
    return response;
  } catch (error) {
    return accessErrorResponse({
      error,
      event: "access.request.denied",
      requestId,
    });
  }
}
