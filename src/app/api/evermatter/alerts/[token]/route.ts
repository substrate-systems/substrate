// The Evermatter path. The /api/exomem route holds the one implementation and keeps
// serving pages loaded before the rename and every other existing caller.
export { DELETE, GET, OPTIONS, PATCH, POST, PUT } from "@/app/api/exomem/alerts/[token]/route";

// Next.js reads segment config from this file's own source, so it is declared here, not re-exported.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
