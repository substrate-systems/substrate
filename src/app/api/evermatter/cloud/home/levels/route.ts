// The Evermatter path. The /api/exomem route holds the one implementation and keeps
// serving pages loaded before the rename and every other existing caller.
export { GET, PUT } from "@/app/api/exomem/cloud/home/levels/route";

// Next.js reads segment config from this file's own source, so it is declared here, not re-exported.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A change reads the levels, sets one and may read them again: three calls of HOME_CALL_MS.
export const maxDuration = 60;
