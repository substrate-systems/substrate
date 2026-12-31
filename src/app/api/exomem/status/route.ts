import { NextRequest, NextResponse } from "next/server";
import { exomemCloudMcpUrlOrNull } from "@/lib/exomem-hosted/cloud-config";
import { cloudExportsEnabled, readCloudExport } from "@/lib/exomem-hosted/cloud-exports";
import { getOwnerCloudHomeStatus } from "@/lib/exomem-hosted/cloud-status";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { safeErrorResponse } from "@/lib/exomem-hosted/next-error-response";
import { resolveExomemSession } from "@/lib/exomem-hosted/sessions";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { listTenantLockHomeNotices } from "@/lib/exomem-hosted/tenant-lock-notices";
import { readTenantLockHomeWait } from "@/lib/exomem-hosted/tenant-lock-waits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Item 6 / task 3.7: never lets a misconfigured Cloud deployment fail the
// whole status check -- the caller still gets a status, just without a
// connector URL to show.
function cloudConnectorUrl(): string | undefined {
  return exomemCloudMcpUrlOrNull() ?? undefined;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const session = await resolveExomemSession(request);
    const tenantId = new URL(request.url).searchParams.get("tenantId");
    // A checkout's rendered ID checks consistency; it grants no authority beyond this session.
    if (tenantId !== null && tenantId !== session.tenantId) throw exomemErrors.entitlementDenied();
    const headers = {
      "cache-control": "private, no-store, max-age=0",
      "x-robots-tag": "noindex, nofollow",
    };
    const { status, storage, importAvailable, custody, runningRelease } =
      await getOwnerCloudHomeStatus(session.tenantId);
    // The export row rides the poll once the export release flag is on.
    const exportSummary = cloudExportsEnabled() ? await readCloudExport(session) : undefined;
    const connectorUrl = cloudConnectorUrl();
    const lockOn = tenantLockEnabled();
    const [lockNotices, lockWait] = lockOn
      ? await Promise.all([
          listTenantLockHomeNotices(session.tenantId),
          readTenantLockHomeWait(session.tenantId),
        ])
      : [];
    return NextResponse.json(
      {
        success: true,
        status,
        storage,
        importAvailable,
        custody,
        runningRelease,
        tenantLock: lockOn,
        ...(lockNotices ? { lockNotices } : {}),
        ...(lockWait ? { lockWait } : {}),
        ...(exportSummary ? { export: exportSummary } : {}),
        ...(connectorUrl ? { cloudConnectorUrl: connectorUrl } : {}),
      },
      { headers }
    );
  } catch (error) {
    const response = safeErrorResponse(error);
    response.headers.set("cache-control", "private, no-store, max-age=0");
    response.headers.set("x-robots-tag", "noindex, nofollow");
    return response;
  }
}
