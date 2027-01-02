import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { beforeEach, describe, it } from "node:test";
import type { ExomemCloudConfig } from "../../lib/exomem-hosted/cloud-config";
import type { ActiveCloudOAuthLogin } from "../../lib/exomem-hosted/cloud-oauth";
import {
  handleCloudDiscoveryRequest,
  handleCloudImportRecipientRequest,
  handleCloudMcpRequest,
  handleCloudUploadRequest,
  resetCloudGatewayConcurrencyForTests,
  type CloudGatewayDependencies,
} from "../cloud-handler";
import { signCloudUploadRoute } from "../cloud-origin";
import { loadCloudUpstream } from "../cloud-upstream";
import { HOLD_OFF_ENV, testUpstream } from "./upstream-fixture";

const CELL = "aaaaaaaaaaaaaaaa";
const RESOURCE = "https://cloud.example.test/mcp/v1";
const BEARER = `Bearer ${"a".repeat(43)}`;
const { privateKey } = generateKeyPairSync("ed25519");
const CONFIG: ExomemCloudConfig = {
  mcpUrl: RESOURCE,
  acceptedResources: [RESOURCE],
  mcpPath: "/mcp",
  cellTokenKey: Buffer.alloc(32, 7),
  artifactSigningKey: privateKey,
  uploadCells: new Set([CELL]),
};
const LOGIN: ActiveCloudOAuthLogin = {
  familyId: randomUUID(),
  grantId: randomUUID(),
  userId: randomUUID(),
  tenantId: randomUUID(),
  clientId: "client-1",
  resource: RESOURCE,
  cellId: CELL,
  cellNamespace: null,
  cellDesiredState: "running",
  client: {
    clientName: null,
    admissionMode: "cimd",
    platform: "claude",
    cimdHost: "claude.ai",
    clientContext: "conversation",
    redirectUris: ["https://client.example.test/callback"],
  },
  firstParty: false,
  reset: null,
};
const STOPPED: ActiveCloudOAuthLogin = { ...LOGIN, cellDesiredState: "stopped" };
const MOVED: ActiveCloudOAuthLogin = { ...LOGIN, cellId: "bbbbbbbbbbbbbbbb" };
const scopes = ["exomem.read", "exomem.write"];

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 2));
}

/** Four calls of the app fill its slots; `release` ends one, so that a waiting call starts. */
async function fullApp() {
  let login: ActiveCloudOAuthLogin | null = LOGIN;
  const reached: string[] = [];
  const replies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const dependencies: CloudGatewayDependencies = {
    upstream: testUpstream(),
    config: CONFIG,
    findAccessToken: async () => login && { ...login, scopes },
    findLogin: async () => login,
    takeRateLimit: async () => true,
    recordAppUse: async () => undefined,
    serviceNoticeHeader: async () => null,
    findImportServingTarget: async () => {
      reached.push("import target");
      return undefined;
    },
    fetchCell: (async (url: string) => {
      const path = new URL(url).pathname;
      if (path !== "/mcp") {
        reached.push(path);
        return Response.json({ code: "OK" }, { status: path === "/upload" ? 201 : 200 });
      }
      return new Response(
        new ReadableStream<Uint8Array>({ start: (controller) => void replies.push(controller) })
      );
    }) as unknown as typeof fetch,
  };
  for (let index = 0; index < 4; index += 1) {
    await handleCloudMcpRequest(
      new Request("http://gateway.invalid/mcp", {
        method: "POST",
        headers: { authorization: BEARER },
        body: "{}",
      }),
      dependencies
    );
  }
  return {
    dependencies,
    reached,
    release(now: ActiveCloudOAuthLogin | null) {
      login = now;
      replies.shift()!.close();
    },
  };
}

const upload = async (dependencies: CloudGatewayDependencies) => {
  const capsule = Buffer.from(await signCloudUploadRoute(LOGIN, privateKey), "ascii");
  const token = `exomem-cloud-upload:v1:${capsule.toString("hex")}:${"ab".repeat(32)}`;
  return handleCloudUploadRequest(
    new Request("http://gateway.invalid/upload", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "multipart/form-data; boundary=x",
      },
      body: "FILE-BYTES",
    }),
    dependencies
  );
};
const discovery = (dependencies: CloudGatewayDependencies) =>
  handleCloudDiscoveryRequest(
    new Request("http://gateway.invalid/.well-known/exomem-cell", {
      headers: { authorization: BEARER },
    }),
    dependencies
  );
const importRecipient = (dependencies: CloudGatewayDependencies) =>
  handleCloudImportRecipientRequest(
    new Request(`http://gateway.invalid/import/recipient?import_id=${randomUUID()}`, {
      headers: { authorization: BEARER },
    }),
    dependencies
  );

describe("what the gateway reads again after a wait", () => {
  beforeEach(() => resetCloudGatewayConcurrencyForTests());

  for (const [route, send, passes] of [
    ["an upload", upload, "/upload"],
    ["a discovery call", discovery, "/.well-known/exomem-cell"],
    ["an import recipient request", importRecipient, "import target"],
  ] as const) {
    it(`${route}: refuses a login that ended, and a stopped cell, while it waited for a slot`, async () => {
      for (const [now, status] of [
        [null, 401],
        [STOPPED, 503],
      ] as const) {
        resetCloudGatewayConcurrencyForTests();
        const app = await fullApp();
        const waiting = send(app.dependencies);
        await settle();
        app.release(now);
        assert.equal((await waiting).status, status);
        assert.deepEqual(app.reached, []);
      }
    });

    it(`${route}: still passes after a wait when nothing changed`, async () => {
      const app = await fullApp();
      const waiting = send(app.dependencies);
      await settle();
      app.release(LOGIN);
      await waiting;
      assert.deepEqual(app.reached, [passes]);
    });
  }

  for (const [change, now] of [
    ["moved to another cell", MOVED],
    ["stopped", STOPPED],
  ] as const) {
    it(`asks for a held call again when its memory ${change}`, async () => {
      const probe = createServer().listen(0, "127.0.0.1");
      await once(probe, "listening");
      const { port } = probe.address() as { port: number };
      probe.close();
      await once(probe, "close");
      const settings = loadCloudUpstream({
        ...HOLD_OFF_ENV,
        EXOMEM_CLOUD_HOLD_BUDGET_SECONDS: "10",
        EXOMEM_CLOUD_HOLD_INTERVAL_MS: "100",
        EXOMEM_CLOUD_HOLD_JITTER_MS: "10",
      });
      let login = LOGIN;
      const held = handleCloudMcpRequest(
        new Request("http://gateway.invalid/mcp", {
          method: "POST",
          headers: { authorization: BEARER, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        {
          config: { ...CONFIG, artifactSigningKey: undefined },
          upstream: settings,
          takeRateLimit: async () => true,
          recordAppUse: async () => undefined,
          serviceNoticeHeader: async () => null,
          findAccessToken: async () => ({ ...login, scopes }),
          cellOrigin: () => `http://127.0.0.1:${port}`,
        }
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      login = now;
      let received = 0;
      const cell = createServer((_request, response) => {
        received += 1;
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      }).listen(port, "127.0.0.1");
      await once(cell, "listening");
      try {
        const answer = await held;
        assert.equal(answer.status, 503);
        assert.ok(answer.headers.get("retry-after"));
        assert.equal(received, 0);
      } finally {
        cell.closeAllConnections();
        cell.close();
        await settings.dispatcher.close();
      }
    });
  }
});
