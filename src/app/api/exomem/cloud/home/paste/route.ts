import { handleCloudHomePasteRequest } from "@/lib/exomem-hosted/cloud-home-mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Covers the 15 s cell save deadline plus sign-in and rate-limit checks.
export const maxDuration = 30;

export async function POST(request: Request): Promise<Response> {
  return handleCloudHomePasteRequest(request);
}
