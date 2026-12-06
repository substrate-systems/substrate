import { NextResponse } from "next/server";
import { ACCESS_RECOVERY_COOKIE_MOVE } from "@/lib/exomem-hosted/access-recovery";
import { moveCookies } from "@/lib/exomem-hosted/cookie-path-move";
import { accessErrorResponse, newRequestId } from "@/lib/exomem-hosted/http";
import {
  MAGIC_CHALLENGE_COOKIE_MOVE,
  validatePublicAccessRequest,
} from "@/lib/exomem-hosted/sessions";
import { SIGN_IN_DEVICE_COOKIE_MOVE } from "@/lib/exomem-hosted/sign-in-device";

// This route keeps the former path and has no /api/evermatter copy on purpose: a browser sends a
// path-scoped cookie only to URLs under its path, and this one is under every former sign-in
// cookie path (/api/exomem/access and /api/exomem/access/magic-link).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The sign-in page calls this once before its first start or code call. It moves the browser's
 * sign-in cookies from the former paths, so the device keeps its own failure budget and a sign-in
 * started before the rename can finish. It reads no account state and sets only values that the
 * browser sent as those cookies, so the same-origin check is its whole guard.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    validatePublicAccessRequest(request);
    return await moveCookies(request, [
      SIGN_IN_DEVICE_COOKIE_MOVE,
      ACCESS_RECOVERY_COOKIE_MOVE,
      MAGIC_CHALLENGE_COOKIE_MOVE,
    ]);
  } catch (error) {
    return accessErrorResponse({
      error,
      event: "access.request.denied",
      requestId: newRequestId(),
    });
  }
}
