import { handleHomeSourceConnectionRequest } from "@/lib/exomem-hosted/cloud-home-source-connection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Covers the 8 s token check and HOME_SAVE_MS, plus sign-in and rate-limit checks.
export const maxDuration = 45;

export async function GET(request: Request): Promise<Response> {
  return handleHomeSourceConnectionRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleHomeSourceConnectionRequest(request);
}
