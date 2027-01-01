import { handleCloudLibraryRequest } from "@/lib/exomem-hosted/cloud-library";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export const POST = (request: Request) => handleCloudLibraryRequest(request, "counts");
