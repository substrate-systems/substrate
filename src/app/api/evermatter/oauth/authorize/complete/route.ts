// The issuer path that discovery names; the legacy route holds the one implementation, which
// serves both paths for connections that discovered either.
export { POST } from "@/app/api/exomem/oauth/authorize/complete/route";

// Next.js reads segment config from this file's own source, so it is declared here, not re-exported.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
