import { handleSourceConnectionLookupRequest } from "@/lib/exomem-hosted/cloud-home-source-connection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The artifact broker's question about a source connection. The identifier is its only credential. */
export async function POST(request: Request): Promise<Response> {
  return handleSourceConnectionLookupRequest(request);
}
