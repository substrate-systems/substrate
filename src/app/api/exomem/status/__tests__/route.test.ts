import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type { LifecycleStatus } from "@/lib/exomem-hosted/cloud-status";

const TENANT = "018f2d91-7c42-7000-8000-000000000081";
const CLOUD_MCP_URL = "https://cloud.example.test/mcp/v1";
const tenantLockEnv = process.env.EXOMEM_TENANT_LOCK;
let cloudStatusCalls = 0;
let cloudResourceConfigured = true;
let lockNoticeCalls = 0;
let lockNotices: unknown[] = [];
let lockWait: object | null = null;
let lockWaitCalls = 0;
let cloudStatus: LifecycleStatus = {
  state: "ready",
  code: "CELL_READY",
  retryable: false,
};

before(() => {
  mock.module("@/lib/exomem-hosted/sessions", {
    namedExports: {
      resolveExomemSession: async () => ({
        id: "session-1",
        userId: "user-1",
        tenantId: TENANT,
        csrfDigest: Buffer.alloc(32),
        expiresAt: "2026-07-13T00:00:00.000Z",
      }),
    },
  });
  mock.module("@/lib/exomem-hosted/cloud-status", {
    namedExports: {
      getOwnerCloudHomeStatus: async (tenantId: string) => {
        assert.equal(tenantId, TENANT);
        cloudStatusCalls += 1;
        return {
          status: cloudStatus,
          storage: { state: "unknown" },
          importAvailable: true,
          runningRelease: "v1.2.3",
        };
      },
    },
  });
  mock.module("@/lib/exomem-hosted/cloud-config", {
    namedExports: {
      exomemCloudMcpUrlOrNull: () => (cloudResourceConfigured ? CLOUD_MCP_URL : null),
    },
  });
  mock.module("@/lib/exomem-hosted/tenant-lock-notices", {
    namedExports: {
      listTenantLockHomeNotices: async (tenantId: string) => {
        assert.equal(tenantId, TENANT);
        lockNoticeCalls += 1;
        return lockNotices;
      },
    },
  });
  mock.module("@/lib/exomem-hosted/tenant-lock-waits", {
    namedExports: {
      readTenantLockHomeWait: async (tenantId: string) => {
        assert.equal(tenantId, TENANT);
        lockWaitCalls += 1;
        return lockWait;
      },
    },
  });
});

after(() => {
  mock.reset();
  if (tenantLockEnv === undefined) delete process.env.EXOMEM_TENANT_LOCK;
  else process.env.EXOMEM_TENANT_LOCK = tenantLockEnv;
});

beforeEach(() => {
  delete process.env.EXOMEM_TENANT_LOCK;
  cloudStatusCalls = 0;
  cloudResourceConfigured = true;
  lockNoticeCalls = 0;
  lockWait = null;
  lockWaitCalls = 0;
  lockNotices = [];
  cloudStatus = { state: "ready", code: "CELL_READY", retryable: false };
});

async function getStatus(query = ""): Promise<Response> {
  const { GET } = await import("../route");
  return GET(
    new Request(
      `https://substratesystems.io/api/exomem/status${query}`
    ) as unknown as import("next/server").NextRequest
  );
}

describe("GET /api/exomem/status", () => {
  it("refuses another account's readiness after the checkout validation cookie changes", async () => {
    const response = await getStatus("?tenantId=018f2d91-7c42-7000-8000-000000000082");
    assert.equal(response.status, 403);
    assert.equal(cloudStatusCalls, 0);
    const body = await response.json();
    assert.equal(body.error.code, "EXOMEM_ENTITLEMENT_DENIED");
    assert.equal(body.status, undefined);
  });

  it("reads the rendered checkout account when its session still matches", async () => {
    const response = await getStatus(`?tenantId=${TENANT}`);
    assert.equal(response.status, 200);
    assert.equal(cloudStatusCalls, 1);
    assert.equal((await response.json()).status.state, "ready");
  });
  it("returns the content-free Cloud cell status and the Cloud MCP connector URL", async () => {
    cloudStatus = { state: "degraded", code: "CELL_NOT_READY", retryable: true };
    const response = await getStatus();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/i);
    const text = await response.text();
    assert.equal(text.includes(TENANT), false);
    const body = JSON.parse(text) as {
      status: { state: string; code: string };
      cloudConnectorUrl?: string;
      importAvailable: boolean;
      runningRelease: string | null;
      tenantLock: boolean;
    };
    assert.equal(body.runningRelease, "v1.2.3");
    assert.equal(body.status.state, "degraded");
    assert.equal(body.status.code, "CELL_NOT_READY");
    assert.equal(body.cloudConnectorUrl, CLOUD_MCP_URL);
    assert.equal(body.importAvailable, true);
    assert.equal(body.tenantLock, false);
    assert.equal("lockNotices" in body, false);
    assert.equal(lockNoticeCalls, 0);
    assert.equal(lockWaitCalls, 0);
    assert.equal(cloudStatusCalls, 1);
  });

  it("reports the tenant-lock switch the lock routes use", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    const response = await getStatus();
    assert.equal(response.status, 200);
    const body = (await response.json()) as { tenantLock: boolean };
    assert.equal(body.tenantLock, true);
  });

  it("passes the owner's lock notices through only while the lock is on", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    lockNotices = [
      {
        noticeId: "018f2d91-7c42-7000-8000-000000000099",
        change: "wrap_added",
        occurredAt: "2026-10-13T09:20:00.000Z",
        retryAt: null,
      },
    ];
    const response = await getStatus();
    assert.equal(response.status, 200);
    const body = (await response.json()) as { lockNotices?: unknown[] };
    assert.deepEqual(body.lockNotices, lockNotices);
    assert.equal(lockNoticeCalls, 1);
  });

  it("reports the request that waits on the lock, and none when none waits", async () => {
    process.env.EXOMEM_TENANT_LOCK = "true";
    assert.equal("lockWait" in (await (await getStatus()).json()), false);
    lockWait = { operation: "export", state: "waiting" };
    assert.deepEqual((await (await getStatus()).json()).lockWait, lockWait);
  });

  it("still answers with a status, and no connector URL, when the Cloud resource is unconfigured", async () => {
    cloudResourceConfigured = false;
    const response = await getStatus();
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      status: { state: string };
      cloudConnectorUrl?: string;
    };
    assert.equal(body.status.state, "ready");
    assert.equal("cloudConnectorUrl" in body, false);
  });
});
