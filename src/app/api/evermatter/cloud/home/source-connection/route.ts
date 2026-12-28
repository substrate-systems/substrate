// The Evermatter path. The /api/exomem route holds the one implementation.
export { GET, POST } from "@/app/api/exomem/cloud/home/source-connection/route";

// Next.js reads segment config from this file's own source, so it is declared here, not re-exported.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Covers the 8 s token check and the 15 s cell call, plus sign-in and rate-limit checks.
export const maxDuration = 30;
