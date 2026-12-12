import { NextResponse } from "next/server";
import { recordCloudRestoreRequest } from "@/lib/exomem-hosted/cloud-restore-requests";
import {
  newRequestId,
  operatorErrorResponse,
  operatorSuccessEvent,
  readOperatorJsonRecord,
  requireRateLimitedExomemOperator,
} from "@/lib/exomem-hosted/operator-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  const requestId = newRequestId();
  try {
    const operator = await requireRateLimitedExomemOperator(request);
    const body = await readOperatorJsonRecord(request);
    const restore = await recordCloudRestoreRequest(body, operator.principalDigest);
    operatorSuccessEvent(requestId);
    return NextResponse.json(
      { success: true, restore, requestId },
      {
        headers: { "Cache-Control": "no-store" },
      }
    );
  } catch (error) {
    return operatorErrorResponse(error, requestId);
  }
}
