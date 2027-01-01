import { handleCloudCollectionsRequest } from "@/lib/exomem-hosted/cloud-collections";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = (request: Request) => handleCloudCollectionsRequest(request, "number");
