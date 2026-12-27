// The Evermatter path. The /api/exomem route holds the one implementation.
export { GET, POST } from "@/app/api/exomem/cloud/home/soundiiz/route";

// Next.js reads segment config from this file's own source, so it is declared here, not re-exported.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;
