import { isIP } from "node:net";
import { NextRequest, NextResponse } from "next/server";
import { normalizeAccessEmail } from "@/lib/exomem-hosted/access";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import {
  newRequestId,
  operatorErrorResponse,
  operatorSuccessEvent,
  readOperatorJsonRecord,
  requireRateLimitedExomemOperator,
} from "@/lib/exomem-hosted/operator-admin";
import { unlockSignInCodes } from "@/lib/exomem-hosted/sign-in-unlock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST `{ email, networkAddress? }`: clears the sign-in code failure budgets that wrong codes
 * spent for one email address, and for one network address when it is given. Operator only.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const requestId = newRequestId();
  try {
    await requireRateLimitedExomemOperator(request);
    const body = await readOperatorJsonRecord(request);
    if (typeof body.email !== "string") throw exomemErrors.invalidRequest();
    let email: string;
    try {
      email = normalizeAccessEmail(body.email);
    } catch {
      throw exomemErrors.invalidRequest();
    }
    const networkAddress = body.networkAddress ?? null;
    if (
      networkAddress !== null &&
      (typeof networkAddress !== "string" || isIP(networkAddress) === 0)
    ) {
      throw exomemErrors.invalidRequest();
    }
    const result = await unlockSignInCodes({ email, networkAddress });
    operatorSuccessEvent(requestId);
    return NextResponse.json({ success: true, ...result, requestId });
  } catch (error) {
    return operatorErrorResponse(error, requestId);
  }
}
