import { NextRequest, NextResponse } from "next/server";
import { alertEndpointNotFound, verifyAlertToken } from "@/lib/exomem-hosted/alert-receiver";
import {
  BACKUP_GROWTH_MAX_BODY_BYTES,
  receiveBackupGrowth,
} from "@/lib/exomem-hosted/backup-growth-receiver";
import { newRequestId, readBoundedJsonRequest } from "@/lib/exomem-hosted/http";
import {
  capabilityEndpointNotFoundResponse,
  safeErrorResponse,
} from "@/lib/exomem-hosted/next-error-response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  const requestId = newRequestId();
  try {
    const { token } = await params;
    if (verifyAlertToken(token) !== "key-watcher") throw alertEndpointNotFound();
    const payload = await readBoundedJsonRequest(request, BACKUP_GROWTH_MAX_BODY_BYTES);
    return NextResponse.json(await receiveBackupGrowth(payload), {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return safeErrorResponse(error, requestId);
  }
}

export const GET = capabilityEndpointNotFoundResponse;
export const PUT = capabilityEndpointNotFoundResponse;
export const PATCH = capabilityEndpointNotFoundResponse;
export const DELETE = capabilityEndpointNotFoundResponse;
export const OPTIONS = capabilityEndpointNotFoundResponse;
