import type { NextResponse } from "next/server";
import { OAUTH_PATH } from "@/lib/exomem-hosted/oauth";
import { authorizationServerMetadataResponse } from "@/lib/exomem-hosted/oauth-metadata";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<NextResponse> {
  return authorizationServerMetadataResponse(request, OAUTH_PATH);
}
