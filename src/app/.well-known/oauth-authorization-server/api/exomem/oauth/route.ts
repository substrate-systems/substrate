import type { NextResponse } from "next/server";
import { LEGACY_OAUTH_PATH } from "@/lib/exomem-hosted/oauth";
import { authorizationServerMetadataResponse } from "@/lib/exomem-hosted/oauth-metadata";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The legacy issuer's metadata: connections that discovered it keep refetching it here.
export async function GET(request: Request): Promise<NextResponse> {
  return authorizationServerMetadataResponse(request, LEGACY_OAUTH_PATH);
}
