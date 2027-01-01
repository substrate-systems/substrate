// The Evermatter path that Home calls. The /api/exomem route holds the one implementation,
// as every Home route does.
export { POST } from "@/app/api/exomem/cloud/home/paste/route";

// Next.js reads segment config from this file's own source, so it is declared here, not re-exported.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Covers the 15 s cell save deadline plus sign-in and rate-limit checks.
export const maxDuration = 30;
