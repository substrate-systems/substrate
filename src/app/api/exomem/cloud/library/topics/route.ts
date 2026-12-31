import { handleCloudLibraryRequest } from "@/lib/exomem-hosted/cloud-library";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = (request: Request) => handleCloudLibraryRequest(request, "topics");
