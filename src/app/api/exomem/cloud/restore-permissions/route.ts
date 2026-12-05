import { handleCloudRestorePermissionRequest } from "@/lib/exomem-hosted/cloud-restore-permission";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleCloudRestorePermissionRequest(request);
}
