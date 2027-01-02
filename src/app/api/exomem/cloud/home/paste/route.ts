import { handleCloudHomePasteRequest } from "@/lib/exomem-hosted/cloud-home-mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Covers HOME_SAVE_MS plus sign-in, rate-limit and text checks.
export const maxDuration = 40;

export async function POST(request: Request): Promise<Response> {
  return handleCloudHomePasteRequest(request);
}
