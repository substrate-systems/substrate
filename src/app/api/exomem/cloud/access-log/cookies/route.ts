import { moveAccessLogCookies } from "@/lib/exomem-hosted/cloud-access-log";

// This route keeps the former path and has no /api/evermatter copy on purpose: a browser sends a
// path-scoped cookie only to URLs under its path, and the log's former cookies live under
// /api/exomem/cloud/access-log.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return moveAccessLogCookies(request);
}
