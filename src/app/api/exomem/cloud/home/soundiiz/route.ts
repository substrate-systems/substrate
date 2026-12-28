import { handleHomeSoundiizRequest } from "@/lib/exomem-hosted/cloud-home-soundiiz";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

export async function GET(request: Request): Promise<Response> {
  return handleHomeSoundiizRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleHomeSoundiizRequest(request);
}
