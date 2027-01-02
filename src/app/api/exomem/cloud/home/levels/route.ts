import { handleCloudHomeLevelsRequest } from "@/lib/exomem-hosted/cloud-home-mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A change reads the levels, sets one and may read them again: three calls of HOME_CALL_MS.
export const maxDuration = 60;

export async function GET(request: Request): Promise<Response> {
  return handleCloudHomeLevelsRequest(request);
}

export async function PUT(request: Request): Promise<Response> {
  return handleCloudHomeLevelsRequest(request);
}
