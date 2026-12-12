import { NextRequest, NextResponse } from "next/server";
import { confirmDeletion } from "@/lib/exomem-hosted/deletion";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { safeErrorResponse } from "@/lib/exomem-hosted/next-error-response";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock-switch";
import {
  LOCK_APP_CODE_KEYS,
  lockAppCodesField,
  proofField,
} from "@/lib/exomem-hosted/tenant-lock-route-input";
import {
  clearSessionCookies,
  resolveExomemSession,
  validateMutationRequest,
} from "@/lib/exomem-hosted/sessions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const session = await resolveExomemSession(request);
    validateMutationRequest(request, session);
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw exomemErrors.invalidRequest();
    }
    // With the tenant lock switch on, a locked cell's deletion may carry its ceremony proof and app
    // codes (the next one only for a locked app); with it off the body is exactly the token.
    const keys = tenantLockEnabled() ? ["token", "proof", ...LOCK_APP_CODE_KEYS] : ["token"];
    if (typeof body.token !== "string" || Object.keys(body).some((key) => !keys.includes(key))) {
      throw exomemErrors.invalidRequest();
    }
    const result = await confirmDeletion(body.token, session, undefined, {
      proof: body.proof === undefined || body.proof === null ? null : proofField(body.proof),
      ...lockAppCodesField(body),
    });
    const response = NextResponse.json(
      { success: true, ...result },
      {
        status: 202,
        headers: {
          "cache-control": "private, no-store, max-age=0",
          "x-robots-tag": "noindex, nofollow",
        },
      }
    );
    clearSessionCookies(response, request);
    return response;
  } catch (error) {
    const response = safeErrorResponse(error);
    response.headers.set("cache-control", "private, no-store, max-age=0");
    response.headers.set("x-robots-tag", "noindex, nofollow");
    return response;
  }
}
