import { handleHomeSourceConnectionRequest } from "@/lib/exomem-hosted/cloud-home-source-connection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Covers the 8 s token check and the 15 s cell call, plus sign-in and rate-limit checks.
export const maxDuration = 30;

export async function GET(request: Request): Promise<Response> {
  return handleHomeSourceConnectionRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleHomeSourceConnectionRequest(request);
}
