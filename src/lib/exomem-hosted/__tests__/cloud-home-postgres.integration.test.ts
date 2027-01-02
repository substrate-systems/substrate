import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { randomCloudCellId } from "../cloud-admission";
import { cloudExportReply, cloudProtectedExportLink } from "../../exomem/cloud-export-contract";
import { GATEWAY_WAIT_MS, HOME_CALL_MS, HOME_LIBRARY_MS } from "../../exomem/gateway-wait";
import {
  handleCloudExportLinkRequest,
  handleCloudExportsRequest,
  readCloudExport,
} from "../cloud-exports";
import {
  handleCloudHomeFilingRequest,
  handleCloudHomeLevelsRequest,
  handleCloudHomeLiveRequest,
  handleCloudHomeWhatsNewRequest,
} from "../cloud-home-mcp";
import { handleCloudCollectionsRequest } from "../cloud-collections";
import { cloudLibraryReleased, handleCloudLibraryRequest } from "../cloud-library";
import { handleCloudViewerRequest } from "../cloud-viewer";
import { findCloudOAuthAccessToken, resolveApprovedCloudOAuthClient } from "../cloud-oauth";
import { getOwnerCloudHomeStatus } from "../cloud-status";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { revokeOAuthAccountForOwnerTenantAtomic } from "../oauth-store";
import { digestSecret, generateExternalToken } from "../security";
import { productionPool } from "./flow-pool";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { handleCloudStorage } from "../cloud-storage";
import { loadExomemPaddleConfig } from "../paddle-config";
import { EXOMEM_ALPHA_BUNDLE } from "../entitlements";
import { createSqlExomemPaddleEventStore } from "../paddle-event-store";
import { dispatchVerifiedExomemPaddleEvent } from "../paddle-webhook";

// The Home channel and the export API against real PostgreSQL. The cell's
// HTTP answer is substituted at the gateway boundary (`fetchCell`); the
// gateway's own token lookup runs for real on every substituted call.

// The export link's per-account rate limit keys its bucket with this key.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const RESOURCE = "https://cloud.example.test/mcp/v1";
const ENV = {
  EXOMEM_CLOUD_MCP_URL: RESOURCE,
  EXOMEM_CLOUD_MCP_PATH: "/mcp/v1",
  EXOMEM_CLOUD_HOME_CHANNEL_ENABLED: "true",
  EXOMEM_CLOUD_EXPORTS_ENABLED: "true",
  EXOMEM_CLOUD_EXPORT_STAGING_ENDPOINT: "https://objects.example.test",
};
/**
 * The parts of a real `memory_settings` reply that Home reads, in the shape that a cell of
 * v0.262.0 gives a caller it answers in the conversation context.
 */
const memorySettings = (levels: { coding: string; conversation: string }) => ({
  settings: [
    {
      name: "involvement",
      value: levels.conversation,
      meaning: "text",
      choices: { off: "text", light: "text", balanced: "text", maximal: "text" },
      applies: "conversation",
      other_context: { coding: levels.coding },
    },
    { name: "notices", value: {}, applies: "every context" },
  ],
});
const SETTINGS = memorySettings({ coding: "balanced", conversation: "balanced" });
const REVISION = "coding=balanced;conversation=balanced";
// The pool that production code runs on: the suite's own, or the web app role's.
let flowPool: Pool;
let pool: Pool;
let schema: string;

type Owner = { userId: string; tenantId: string; cellId: string; cookie: string; csrf: string };
type CellCall = {
  tool: string;
  arguments: Record<string, unknown>;
  bearer: string;
  routedTenantId: string;
  routedCellId: string;
  firstParty: boolean;
  rawBody: string;
};

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    const text = strings.reduce(
      (result, part, index) => result + (index ? `$${index}` : "") + part,
      ""
    );
    const result = await client.query(text, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  };
}

async function owner(
  cell: { desired?: string; ready?: boolean; image?: string | null } = {}
): Promise<Owner> {
  const user = await pool.query("INSERT INTO exomem_users (email) VALUES ($1) RETURNING id", [
    `home-${randomUUID()}@example.test`,
  ]);
  const userId = user.rows[0].id;
  const tenant = await pool.query(
    "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running') RETURNING id",
    [userId]
  );
  const tenantId = tenant.rows[0].id;
  const cellId = randomCloudCellId();
  const desired = cell.desired ?? "running";
  await pool.query(
    "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ($1, $2, $3)",
    [cellId, tenantId, desired]
  );
  await pool.query(
    "UPDATE exomem_cloud_cells SET ready = $2, observed_state = $3, observed_image = $4 WHERE cell_id = $1",
    [
      cellId,
      cell.ready ?? true,
      desired === "stopped" ? "stopped" : desired,
      cell.image === undefined
        ? "registry.example.test/exomem@sha256:" + "a".repeat(64)
        : cell.image,
    ]
  );
  const cookie = generateExternalToken();
  const csrf = generateExternalToken();
  await pool.query(
    "INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
    [userId, tenantId, digestSecret(cookie), digestSecret(csrf)]
  );
  return { userId, tenantId, cellId, cookie, csrf };
}

function browserRequest(who: Owner, method: string, path: string, body?: unknown): Request {
  return new Request(`https://app.example.test${path}`, {
    method,
    headers: {
      cookie: `exomem_session=${who.cookie}; exomem_csrf=${who.csrf}`,
      origin: "https://app.example.test",
      host: "app.example.test",
      "x-exomem-csrf": who.csrf,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * A stand-in for the gateway and the cell behind it. It resolves the bearer
 * with the gateway's real lookup, as the gateway does, and refuses an
 * unknown token with the gateway's 401. `answer` returns the tool's
 * structured content, or a whole Response for the cases that need one.
 */
function fakeCell(answer: (call: CellCall) => unknown) {
  const calls: CellCall[] = [];
  const fetchCell = (async (_url: string, init: RequestInit) => {
    const bearer = new Headers(init.headers).get("authorization")!.slice("Bearer ".length);
    const access = await findCloudOAuthAccessToken(digestSecret(bearer), [RESOURCE]);
    if (!access) return Response.json({ error: "ACCESS_TOKEN_INVALID" }, { status: 401 });
    const rawBody = String(init.body);
    const request = JSON.parse(rawBody);
    const call: CellCall = {
      tool: request.params.name,
      arguments: request.params.arguments,
      bearer,
      routedTenantId: access.tenantId,
      routedCellId: access.cellId,
      firstParty: access.firstParty,
      rawBody,
    };
    calls.push(call);
    const result = answer(call);
    if (result instanceof Response) return result;
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: { isError: false, structuredContent: result, content: [] },
    });
  }) as unknown as typeof fetch;
  return { fetchCell, calls };
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function getLevels(who: Owner, fetchCell: typeof fetch): Promise<Response> {
  return handleCloudHomeLevelsRequest(browserRequest(who, "GET", "/api/exomem/cloud/home/levels"), {
    fetchCell,
    env: ENV,
  });
}

async function putLevel(who: Owner, fetchCell: typeof fetch, body: unknown): Promise<Response> {
  return handleCloudHomeLevelsRequest(
    browserRequest(who, "PUT", "/api/exomem/cloud/home/levels", body),
    { fetchCell, env: ENV }
  );
}

// A cell serves each release's sentences; a newer one adds `items` with a title each.
type CellRelease = {
  version: string;
  released_on: string;
  notes: string[];
  items?: { title: string | null; text: string; group?: string | null }[];
};

/** A cell that runs `version` and serves `releases` for the `whats_new` section. */
function whatsNewCell(version: string, releases: CellRelease[]) {
  return fakeCell(() => ({
    contract_version: "1",
    section: "whats_new",
    whats_new: { version, releases },
  }));
}

async function getWhatsNew(who: Owner, fetchCell: typeof fetch): Promise<Record<string, unknown>> {
  return json(
    await handleCloudHomeWhatsNewRequest(
      browserRequest(who, "GET", "/api/exomem/cloud/home/whats-new"),
      { fetchCell, env: ENV }
    )
  );
}

async function dismissWhatsNew(who: Owner, body: unknown): Promise<Response> {
  return handleCloudHomeWhatsNewRequest(
    browserRequest(who, "POST", "/api/exomem/cloud/home/whats-new", body),
    { env: ENV }
  );
}

async function dismissedVersion(who: Owner): Promise<string | null> {
  const { rows } = await pool.query(
    "SELECT whats_new_dismissed_version AS version FROM exomem_tenants WHERE id = $1",
    [who.tenantId]
  );
  return rows[0].version;
}

async function startExport(who: Owner, body: unknown = {}): Promise<Response> {
  return handleCloudExportsRequest(browserRequest(who, "POST", "/api/exomem/cloud/exports", body), {
    env: ENV,
  });
}

async function requestLink(who: Owner, exportId: string, linkWaitMs = 300): Promise<Response> {
  return handleCloudExportLinkRequest(
    browserRequest(who, "POST", `/api/exomem/cloud/exports/${exportId}/link`),
    exportId,
    { env: ENV, linkWaitMs }
  );
}

/** An access token for the CLI client, as `exomem cloud export` presents it to the export API. */
async function mintCliToken(
  who: Owner,
  options: { resource?: string; scopes?: string[] } = {}
): Promise<string> {
  const resource = options.resource ?? RESOURCE;
  const scopes = options.scopes ?? ["exomem.read", "exomem.write"];
  const client = await pool.query(
    "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
  );
  const clientId = client.rows[0].id;
  const grant = await pool.query(
    "INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [who.userId, who.tenantId, clientId, resource, scopes]
  );
  const family = await pool.query(
    "INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at) VALUES ($1, $2, now() + interval '1 day') RETURNING id",
    [grant.rows[0].id, clientId]
  );
  const token = generateExternalToken();
  await pool.query(
    "INSERT INTO exomem_oauth_access_tokens (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at) VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 hour')",
    [digestSecret(token), grant.rows[0].id, family.rows[0].id, clientId, resource, scopes]
  );
  return token;
}

function bearerRequest(token: string, method: string, path: string, body?: unknown): Request {
  return new Request(`https://app.example.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** What cellctl writes when it finishes packing (its own columns only). */
async function markReady(exportId: string, hours = 24): Promise<void> {
  await pool.query(
    `UPDATE exomem_cloud_exports
     SET observed_state = 'ready', archive_bytes = 2048, archive_sha256 = $2,
         ready_at = now(), expires_at = now() + make_interval(hours => $3)
     WHERE export_id = $1`,
    [exportId, "b".repeat(64), hours]
  );
}

/** An encrypted export of the owner's enrolled cell, started through the API with a signed grant. */
async function startProtectedExport(who: Owner): Promise<string> {
  const { privateKey } = generateKeyPairSync("ed25519");
  const env = {
    ...ENV,
    EXOMEM_CLOUD_GRANT_SIGNING_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
  await pool.query(
    "UPDATE exomem_cloud_cells SET encrypted_exports_enrolled_at = now() WHERE cell_id = $1",
    [who.cellId]
  );
  const exportId = randomUUID();
  const started = await handleCloudExportsRequest(
    browserRequest(who, "POST", "/api/exomem/cloud/exports", {
      format: "age-v1",
      export_id: exportId,
      recipient: await identityToRecipient(await generateIdentity()),
    }),
    { env }
  );
  assert.equal(started.status, 201);
  return exportId;
}

/** The storage binding that the executor reads an export from. */
async function recordSourceBinding(who: Owner): Promise<string> {
  const binding = randomUUID();
  await pool.query(
    `INSERT INTO exomem_cloud_storage_bindings
       (storage_binding_id, cell_id, provider, csi_volume_handle, namespace_uid, claim_uid, volume_uid)
     VALUES ($1, $2, 'hetzner', $3, $4, $5, $6)`,
    [binding, who.cellId, randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  );
  return binding;
}

/**
 * What the protected executor records when it publishes an export: the cell's source binding and the
 * attempt through every phase, verification and the link it presigned. The default link names the
 * published version, as the executor's presign does.
 */
async function publishProtectedExport(
  who: Owner,
  exportId: string,
  link = "https://objects.example.test/exports/object.age?versionId=version-1"
): Promise<void> {
  await pool.query(
    `INSERT INTO exomem_cloud_export_attempts
       (export_id, cell_id, source_binding_id, authority_until, pause_pod_uid, captured_at,
        staging_namespace_uid, staging_claim_uid, staging_volume_uid, staging_provider, staging_csi_volume_handle,
        upload_id, pack_pod_uid, sealed_bytes, sealed_sha256, sealed_parts, version_id, completed_at,
        verified_at, link_url, link_expires_at)
     VALUES ($1, $2, $3, now() + interval '72 hours', $4, now(), $5, $6, $7, 'hetzner', 'staging-volume',
             'upload-1', $8, 12582912, $9, 3, 'version-1', now(), now(), $10, now() + interval '24 hours')`,
    [
      exportId,
      who.cellId,
      await recordSourceBinding(who),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      "c".repeat(64),
      link,
    ]
  );
}

async function showExport(
  who: Owner
): Promise<ReturnType<typeof cloudExportReply.parse>["export"]> {
  const shown = await handleCloudExportsRequest(
    browserRequest(who, "GET", "/api/exomem/cloud/exports"),
    {
      env: ENV,
    }
  );
  return cloudExportReply.parse(await shown.json()).export;
}

function requestProtectedLink(
  who: Owner,
  exportId: string,
  env: Record<string, string> = ENV
): Promise<Response> {
  return handleCloudExportLinkRequest(
    browserRequest(who, "POST", `/api/exomem/cloud/exports/${exportId}/link`, { format: "age-v1" }),
    exportId,
    { env, linkWaitMs: 300 }
  );
}

/** Substitute only the billing provider; owner, operation and capacity writes use PostgreSQL. */
async function storageFixture() {
  const who = await owner();
  const subscriptionId = `sub_${randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const customerId = `ctm_${randomUUID().replaceAll("-", "").slice(0, 26)}`;
  const basePrice = `pri_${"a".repeat(26)}`;
  const storagePrice = `pri_${"b".repeat(26)}`;
  const otherPrice = `pri_${"c".repeat(26)}`;
  const productId = `pro_${"d".repeat(26)}`;
  const env = {
    PADDLE_ENVIRONMENT: "sandbox",
    PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
    PADDLE_WEBHOOK_SECRET: "fixture-webhook",
    EXOMEM_PADDLE_PRODUCT_ID: productId,
    EXOMEM_PADDLE_PRICE_ID: basePrice,
  };
  const current = {
    id: subscriptionId,
    customer_id: customerId,
    status: "active",
    updated_at: "2026-01-01T00:00:00Z",
    currency_code: "EUR",
    billing_cycle: { interval: "month", frequency: 1 },
    collection_mode: "automatic",
    scheduled_change: null,
    custom_data: {
      user_id: who.userId,
      tenant_id: who.tenantId,
      product_key: "exomem-hosted",
    } as Record<string, unknown>,
    items: [
      { price: { id: basePrice, product_id: productId }, quantity: 1 },
      { price: { id: otherPrice, product_id: "pro_other" }, quantity: 3 },
    ],
  };
  await pool.query(
    `INSERT INTO exomem_entitlements(tenant_id,source,source_state,effective_state,resource_limits,provider_environment,provider_customer_ref,provider_subscription_ref)
     VALUES($1,'paddle','active','active',$2,'sandbox',$3,$4)`,
    [who.tenantId, EXOMEM_ALPHA_BUNDLE.resourceLimits, customerId, subscriptionId]
  );
  await pool.query(
    `UPDATE exomem_cloud_cells SET observed_storage_pvc_uid='claim-original',observed_storage_pvc_version='1',
     observed_storage_capacity_bytes=10737418240,observed_storage_generation=generation,observed_storage_at=now() WHERE cell_id=$1`,
    [who.cellId]
  );
  const billing = {
    calls: 0,
    loseResponse: false,
    decline: false,
    paid: true,
    cardReady: false,
    due: "198",
    actualDue: "197",
  };
  const cardId = `txn_${"e".repeat(26)}`;
  const paymentId = `txn_${"f".repeat(26)}`;
  let charged: { items: typeof current.items; custom_data: typeof current.custom_data } | null =
    null;
  const transport = async (path: string, init?: RequestInit) => {
    if (path === `/prices/${storagePrice}`)
      return Response.json({
        data: {
          id: storagePrice,
          product_id: `pro_${"b".repeat(26)}`,
          status: "active",
          billing_cycle: { interval: "month", frequency: 1 },
          trial_period: null,
          tax_mode: "location",
          quantity: { minimum: 1, maximum: 100 },
          custom_data: { exomem_storage_bytes: 10_000_000_000, exomem_storage_packs: [1, 5, 10] },
        },
      });
    if (path === `/subscriptions/${subscriptionId}/preview`)
      return Response.json({
        data: {
          currency_code: "EUR",
          next_billed_at: "2026-02-01T00:00:00Z",
          consent_requirements: [],
          immediate_transaction:
            billing.due === "0"
              ? null
              : {
                  details: {
                    totals: { grand_total: billing.due, tax: "38", currency_code: "EUR" },
                  },
                },
          recurring_transaction_details: { totals: { grand_total: "1200", currency_code: "EUR" } },
        },
      });
    if (path === `/subscriptions/${subscriptionId}/update-payment-method-transaction`)
      return Response.json({
        data: {
          id: cardId,
          customer_id: customerId,
          subscription_id: subscriptionId,
          origin: "subscription_payment_method_change",
          status: "ready",
        },
      });
    if (path === `/transactions/${cardId}`)
      return Response.json({
        data: {
          id: cardId,
          customer_id: customerId,
          subscription_id: subscriptionId,
          origin: "subscription_payment_method_change",
          status: billing.cardReady ? "completed" : "ready",
        },
      });
    if (path.startsWith("/transactions?"))
      return Response.json({
        data:
          billing.paid && charged
            ? [
                {
                  id: paymentId,
                  customer_id: customerId,
                  subscription_id: subscriptionId,
                  origin: "subscription_update",
                  status: "completed",
                  custom_data: charged.custom_data,
                  items: charged.items,
                  details: {
                    totals: { grand_total: billing.actualDue, tax: "37", currency_code: "EUR" },
                  },
                },
              ]
            : [],
        meta: { pagination: { has_more: false } },
      });
    if (path === `/subscriptions/${subscriptionId}` && init?.method === "PATCH") {
      billing.calls += 1;
      const body = JSON.parse(String(init.body));
      assert.equal(body.proration_billing_mode, "prorated_immediately");
      assert.equal(body.on_payment_failure, "prevent_change");
      if (billing.decline)
        return Response.json({ error: { code: "subscription_payment_declined" } }, { status: 400 });
      current.items = body.items.map((item: { price_id: string; quantity: number }) => ({
        price: {
          id: item.price_id,
          product_id: item.price_id === basePrice ? productId : "pro_other",
        },
        quantity: item.quantity,
      }));
      current.custom_data = body.custom_data;
      charged = structuredClone({ items: current.items, custom_data: current.custom_data });
      current.updated_at = "2026-01-01T00:01:00Z";
      if (billing.loseResponse) throw new TypeError("provider response lost");
      return Response.json({ data: current });
    }
    if (path === `/subscriptions/${subscriptionId}`) return Response.json({ data: current });
    throw new Error(`Unexpected provider endpoint: ${path}`);
  };
  const deps = { config: loadExomemPaddleConfig(env), priceId: storagePrice, transport };
  const call = (
    request:
      | { action: "inspect" }
      | { action: "preview"; quantity: number }
      | { action: "confirm" | "status" | "payment-method"; operationId: string }
  ) =>
    handleCloudStorage(
      who.userId,
      who.tenantId,
      request.action === "inspect" ? request : { ...request, tenantBinding: who.tenantId },
      deps
    );
  return { who, deps, call, billing, current, basePrice, otherPrice, storagePrice, env };
}

describe("Cloud Home channel and exports PostgreSQL boundary", { skip: !databaseUrl }, () => {
  before(async () => {
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    schema = `cloud_home_it_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.end();
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    pool = new Pool({ connectionString: scoped.toString() });
    flowPool = await productionPool(scoped.toString(), schema!);
    __setExomemSqlForTests(taggedSql(flowPool));
    __setExomemTransactionForTests(async (work) => {
      const client = await flowPool!.connect();
      try {
        await client.query("BEGIN");
        const result = await work(taggedSql(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await flowPool?.end();
    await pool?.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  });

  describe("Manual storage", () => {
    it("preserves existing items and waits for matching claim capacity and generation after payment", async () => {
      const f = await storageFixture();
      const inspected = await f.call({ action: "inspect" });
      assert.equal(
        inspected.packs?.find((pack) => pack.quantity === 1)?.targetBytes,
        20 * 1024 ** 3
      );
      const preview = (await f.call({ action: "preview", quantity: 1 })).operation!;
      const confirmed = (await f.call({ action: "confirm", operationId: preview.id })).operation!;
      assert.equal(confirmed.state, "paid");
      assert.equal(confirmed.quote.due.amount, "197");
      assert.equal(f.billing.calls, 1);
      assert.equal(f.current.items.find((x) => x.price.id === f.otherPrice)?.quantity, 3);
      assert.equal(f.current.items.find((x) => x.price.id === f.basePrice)?.quantity, 1);
      const row = (
        await pool.query("SELECT * FROM exomem_cloud_cells WHERE cell_id=$1", [f.who.cellId])
      ).rows[0];
      assert.equal(row.storage_gib, 20);
      assert.equal(
        (await f.call({ action: "status", operationId: preview.id })).operation!.state,
        "paid"
      );
      await pool.query(
        "UPDATE exomem_cloud_cells SET observed_storage_capacity_bytes=21474836480,observed_storage_generation=generation,observed_storage_pvc_uid='different-claim',observed_storage_at=now() WHERE cell_id=$1",
        [f.who.cellId]
      );
      assert.equal(
        (await f.call({ action: "status", operationId: preview.id })).operation!.state,
        "paid"
      );
      await pool.query(
        "UPDATE exomem_cloud_cells SET observed_storage_pvc_uid='claim-original',observed_storage_generation=generation-1 WHERE cell_id=$1",
        [f.who.cellId]
      );
      assert.equal(
        (await f.call({ action: "status", operationId: preview.id })).operation!.state,
        "paid"
      );
      await pool.query(
        "UPDATE exomem_cloud_cells SET observed_storage_generation=generation WHERE cell_id=$1",
        [f.who.cellId]
      );
      assert.equal(
        (await f.call({ action: "status", operationId: preview.id })).operation!.state,
        "applied"
      );
      const event = await dispatchVerifiedExomemPaddleEvent(
        {
          event_id: `evt_${"g".repeat(26)}`,
          event_type: "subscription.updated",
          occurred_at: new Date().toISOString(),
          data: f.current,
        },
        {
          env: f.env,
          store: createSqlExomemPaddleEventStore(taggedSql(flowPool!)),
          cloudHook: async () => {},
        }
      );
      assert.deepEqual(event, { kind: "handled", outcome: "applied" });
      const entitlement = (
        await pool.query(
          "SELECT paid_storage_bytes,resource_limits FROM exomem_entitlements WHERE tenant_id=$1",
          [f.who.tenantId]
        )
      ).rows[0];
      assert.equal(Number(entitlement.paid_storage_bytes), 10_000_000_000);
      assert.equal(
        entitlement.resource_limits.storageBytes,
        EXOMEM_ALPHA_BUNDLE.resourceLimits.storageBytes + 10_000_000_000
      );
    });

    it("does not repeat a charge after concurrent confirmation and a lost provider response", async () => {
      const f = await storageFixture();
      f.billing.loseResponse = true;
      const preview = (await f.call({ action: "preview", quantity: 1 })).operation!;
      await Promise.all([
        f.call({ action: "confirm", operationId: preview.id }),
        f.call({ action: "confirm", operationId: preview.id }),
      ]);
      assert.equal(f.billing.calls, 1);
      assert.equal(
        (await f.call({ action: "status", operationId: preview.id })).operation!.state,
        "paid"
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM exomem_cloud_storage_operations WHERE tenant_id=$1",
            [f.who.tenantId]
          )
        ).rows[0].count,
        "1"
      );
    });

    it("recovers paid storage after a friend conversion changes the base item", async () => {
      const f = await storageFixture();
      f.billing.loseResponse = true;
      const preview = (await f.call({ action: "preview", quantity: 1 })).operation!;
      assert.equal(
        (await f.call({ action: "confirm", operationId: preview.id })).operation!.state,
        "unknown"
      );
      f.current.items.find((item) => item.price.id === f.basePrice)!.price.id =
        `pri_${"h".repeat(26)}`;

      assert.equal(
        (await f.call({ action: "status", operationId: preview.id })).operation!.state,
        "paid"
      );
      assert.equal(f.billing.calls, 1);
    });

    it("recovers a zero-due confirmation after a nonzero preview and lost response", async () => {
      const f = await storageFixture();
      const preview = (await f.call({ action: "preview", quantity: 1 })).operation!;
      f.billing.due = "0";
      f.billing.paid = false;
      f.billing.loseResponse = true;
      assert.equal(
        (await f.call({ action: "confirm", operationId: preview.id })).operation!.state,
        "unknown"
      );

      const recovered = (await f.call({ action: "status", operationId: preview.id })).operation!;
      assert.equal(recovered.state, "paid");
      assert.equal(recovered.quote.due.amount, "0");
      assert.equal(f.billing.calls, 1);
    });

    it("refuses a higher quote before submitting a provider update", async () => {
      const f = await storageFixture();
      const preview = (await f.call({ action: "preview", quantity: 1 })).operation!;
      f.billing.due = "250";
      assert.equal(
        (await f.call({ action: "confirm", operationId: preview.id })).operation!.state,
        "failed"
      );
      assert.equal(f.billing.calls, 0);
    });

    it("does not let another owner inspect or confirm an operation", async () => {
      const f = await storageFixture();
      const other = await storageFixture();
      const preview = (await f.call({ action: "preview", quantity: 1 })).operation!;
      await assert.rejects(other.call({ action: "confirm", operationId: preview.id }), {
        status: 403,
      });
      assert.equal(f.billing.calls + other.billing.calls, 0);
    });

    it("requires provider card recovery and a fresh priced confirmation after a decline", async () => {
      const f = await storageFixture();
      f.billing.decline = true;
      const preview = (await f.call({ action: "preview", quantity: 1 })).operation!;
      assert.equal(
        (await f.call({ action: "confirm", operationId: preview.id })).operation!.state,
        "payment_required"
      );
      const recovery = (await f.call({ action: "payment-method", operationId: preview.id }))
        .operation!;
      assert.ok(recovery.recoveryTransactionId);
      await assert.rejects(f.call({ action: "preview", quantity: 1 }), {
        code: "STORAGE_CONFLICT",
      });
      assert.equal(
        (
          await pool.query("SELECT storage_gib FROM exomem_cloud_cells WHERE cell_id=$1", [
            f.who.cellId,
          ])
        ).rows[0].storage_gib,
        10
      );
      f.billing.cardReady = true;
      f.billing.decline = false;
      const retry = (await f.call({ action: "preview", quantity: 1 })).operation!;
      assert.notEqual(retry.id, preview.id);
      assert.equal(
        (await f.call({ action: "confirm", operationId: retry.id })).operation!.state,
        "paid"
      );
      assert.equal(f.billing.calls, 2);
    });
  });

  describe("Home channel", () => {
    it("mints a token that the gateway routes only to the session's own cell, for 120 seconds", async () => {
      const alice = await owner();
      const bob = await owner();
      const cell = fakeCell(() => SETTINGS);

      assert.equal((await getLevels(alice, cell.fetchCell)).status, 200);
      assert.equal((await getLevels(bob, cell.fetchCell)).status, 200);

      const [aliceCall, bobCall] = cell.calls;
      assert.equal(aliceCall!.routedTenantId, alice.tenantId);
      assert.equal(aliceCall!.routedCellId, alice.cellId);
      assert.equal(bobCall!.routedCellId, bob.cellId);
      assert.notEqual(aliceCall!.bearer, bobCall!.bearer);
      assert.equal(aliceCall!.firstParty, true);
      // The request names no tenant or cell; the gateway routes from the token alone.
      assert.equal(aliceCall!.rawBody.includes(alice.tenantId), false);
      assert.equal(aliceCall!.rawBody.includes(alice.cellId), false);
      const { rows } = await pool.query(
        `SELECT token.scopes, token.resource, client.admission_mode,
                extract(epoch FROM token.expires_at - token.created_at)::integer AS lifetime_seconds
         FROM exomem_oauth_access_tokens AS token
         JOIN exomem_oauth_clients AS client ON client.id = token.client_id
         WHERE token.access_digest = $1`,
        [digestSecret(aliceCall!.bearer)]
      );
      assert.deepEqual(rows[0].scopes, ["exomem.read", "exomem.write"]);
      assert.equal(rows[0].resource, RESOURCE);
      assert.equal(rows[0].lifetime_seconds, 120);
      assert.equal(rows[0].admission_mode, "first_party");
    });

    it("records the Home family once and the access token of each mint", async () => {
      const alice = await owner();
      const cell = fakeCell(() => SETTINGS);
      const recorded = async () =>
        (
          await pool.query(
            `SELECT credential_kind, count(*)::int AS count FROM exomem_cloud_issuance_log
             WHERE tenant_id = $1 AND user_id = $2 GROUP BY credential_kind ORDER BY credential_kind`,
            [alice.tenantId, alice.userId]
          )
        ).rows;
      assert.equal((await getLevels(alice, cell.fetchCell)).status, 200);
      assert.deepEqual(await recorded(), [
        { credential_kind: "access_token", count: 1 },
        { credential_kind: "browser_session", count: 1 },
        { credential_kind: "token_family", count: 1 },
      ]);
      assert.equal((await getLevels(alice, cell.fetchCell)).status, 200);
      assert.deepEqual(await recorded(), [
        { credential_kind: "access_token", count: 2 },
        { credential_kind: "browser_session", count: 1 },
        { credential_kind: "token_family", count: 1 },
      ]);
    });

    it("lets the gateway refuse a Home token minted before an account block or a started deletion", async () => {
      const blocked = await owner();
      const deleting = await owner();
      const cell = fakeCell(() => SETTINGS);
      await getLevels(blocked, cell.fetchCell);
      await getLevels(deleting, cell.fetchCell);
      const [blockedCall, deletingCall] = cell.calls;

      await revokeOAuthAccountForOwnerTenantAtomic({
        ownerUserId: blocked.userId,
        tenantId: blocked.tenantId,
      });
      await pool.query("UPDATE exomem_tenants SET status = 'deletion_pending' WHERE id = $1", [
        deleting.tenantId,
      ]);

      assert.equal(
        await findCloudOAuthAccessToken(digestSecret(blockedCall!.bearer), [RESOURCE]),
        null
      );
      assert.equal(
        await findCloudOAuthAccessToken(digestSecret(deletingCall!.bearer), [RESOURCE]),
        null
      );
    });

    it("replaces a Home grant left by a reviewer credential the session no longer carries", async () => {
      const alice = await owner();
      const credential = await pool.query(
        `INSERT INTO exomem_marketplace_reviewer_credentials (
           provider, username_digest, password_hash, owner_user_id, tenant_id, fixture_version,
           fixture_payload_digest, created_by_principal_digest, expires_at, credential_kind
         ) VALUES ('anthropic', $1, '$argon2id$test', $2, $3, 'sample-v1', $4, $5,
                   now() + interval '1 day', 'cloud_provider_review') RETURNING id`,
        [
          digestSecret(randomUUID()),
          alice.userId,
          alice.tenantId,
          "a".repeat(64),
          digestSecret(randomUUID()),
        ]
      );
      const old = await pool.query(
        `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes, reviewer_credential_id)
         SELECT $1, $2, id, $3, ARRAY['exomem.read', 'exomem.write'], $4
         FROM exomem_oauth_clients WHERE admission_mode = 'first_party' RETURNING id`,
        [alice.userId, alice.tenantId, RESOURCE, credential.rows[0].id]
      );
      const cell = fakeCell(() => SETTINGS);

      assert.equal((await getLevels(alice, cell.fetchCell)).status, 200);
      assert.equal(cell.calls[0]!.routedCellId, alice.cellId);
      const retired = await pool.query("SELECT revoked_at FROM exomem_oauth_grants WHERE id = $1", [
        old.rows[0].id,
      ]);
      assert.notEqual(retired.rows[0].revoked_at, null);
    });

    it("retires a Home grant that an interactive authorization wrote before the mint reuses it", async () => {
      // What a browser authorization and code exchange write for a client: a
      // grant, a family and a 900-second access token, plus a refresh token
      // when the app asked for offline access.
      async function interactiveLineage(
        who: Owner,
        lineage: { refreshAllowed: boolean; accessIssuedSecondsAgo: number }
      ): Promise<{ grantId: string; access: string }> {
        const access = generateExternalToken();
        const { rows } = await pool.query(
          `WITH oauth_grant AS (
             INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes, refresh_allowed)
             SELECT $1, $2, id, $3, ARRAY['exomem.read', 'exomem.write'], $4
             FROM exomem_oauth_clients WHERE admission_mode = 'first_party'
             RETURNING id, client_id
           ), family AS (
             INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at)
             SELECT id, client_id, now() + interval '30 days' FROM oauth_grant
             RETURNING id, grant_id, client_id
           ), refresh AS (
             INSERT INTO exomem_oauth_refresh_tokens (refresh_digest, family_id, expires_at)
             SELECT $5, id, now() + interval '30 days' FROM family WHERE $4
           )
           INSERT INTO exomem_oauth_access_tokens (
             access_digest, grant_id, family_id, client_id, resource, scopes, created_at, expires_at
           )
           SELECT $6, grant_id, id, client_id, $3, ARRAY['exomem.read', 'exomem.write'],
                  now() - make_interval(secs => $7), now() - make_interval(secs => $7) + interval '900 seconds'
           FROM family
           RETURNING grant_id`,
          [
            who.userId,
            who.tenantId,
            RESOURCE,
            lineage.refreshAllowed,
            digestSecret(randomUUID()),
            digestSecret(access),
            lineage.accessIssuedSecondsAgo,
          ]
        );
        return { grantId: rows[0].grant_id, access };
      }
      // A refreshable lineage whose access token has expired, and one without
      // refresh whose access token still has minutes left.
      const refreshable = await owner();
      const live = await owner();
      const refreshableLineage = await interactiveLineage(refreshable, {
        refreshAllowed: true,
        accessIssuedSecondsAgo: 1200,
      });
      const liveLineage = await interactiveLineage(live, {
        refreshAllowed: false,
        accessIssuedSecondsAgo: 60,
      });
      assert.ok(await findCloudOAuthAccessToken(digestSecret(liveLineage.access), [RESOURCE]));
      const cell = fakeCell(() => SETTINGS);

      assert.equal((await getLevels(refreshable, cell.fetchCell)).status, 200);
      assert.equal((await getLevels(live, cell.fetchCell)).status, 200);

      assert.equal(
        await findCloudOAuthAccessToken(digestSecret(liveLineage.access), [RESOURCE]),
        null
      );
      for (const [index, retired] of [refreshableLineage, liveLineage].entries()) {
        const minted = await findCloudOAuthAccessToken(digestSecret(cell.calls[index]!.bearer), [
          RESOURCE,
        ]);
        assert.notEqual(minted!.grantId, retired.grantId);
        const grant = await pool.query("SELECT revoked_at FROM exomem_oauth_grants WHERE id = $1", [
          retired.grantId,
        ]);
        assert.notEqual(grant.rows[0].revoked_at, null);
      }
    });

    it("answers unavailable, not an error, while an operator has disabled the Home client", async () => {
      const alice = await owner();
      const cell = fakeCell(() => assert.fail("no token exists to call the cell with"));
      await pool.query(
        "UPDATE exomem_oauth_clients SET enabled = false WHERE admission_mode = 'first_party'"
      );
      try {
        const levels = await getLevels(alice, cell.fetchCell);
        assert.equal(levels.status, 200);
        assert.deepEqual(await json(levels), {
          state: "unavailable",
          reason: "HOME_CLIENT_DISABLED",
        });
        const live = await handleCloudHomeLiveRequest(
          browserRequest(alice, "GET", "/api/exomem/cloud/home/live"),
          { fetchCell: cell.fetchCell, env: ENV }
        );
        assert.deepEqual(await json(live), {
          state: "unavailable",
          reason: "HOME_CLIENT_DISABLED",
        });
      } finally {
        await pool.query(
          "UPDATE exomem_oauth_clients SET enabled = true WHERE admission_mode = 'first_party'"
        );
      }
    });

    it("answers unavailable, not an error, when an OAuth block lands while Home is calling", async () => {
      const alice = await owner();
      // The session lookup refuses a blocked account, so the block lands in
      // the window after the session and cell checks, before the mint.
      __setExomemSqlForTests(async (strings, ...values) => {
        const result = await taggedSql(flowPool!)(strings, ...values);
        if (strings.join("").includes("exomem-cloud:home-serving-cell")) {
          await revokeOAuthAccountForOwnerTenantAtomic({
            ownerUserId: alice.userId,
            tenantId: alice.tenantId,
          });
        }
        return result;
      });
      const cell = fakeCell(() => assert.fail("a blocked account gets no token to call with"));
      try {
        const levels = await getLevels(alice, cell.fetchCell);
        assert.equal(levels.status, 200);
        assert.deepEqual(await json(levels), {
          state: "unavailable",
          reason: "ACCOUNT_ACCESS_CLOSED",
        });
      } finally {
        __setExomemSqlForTests(taggedSql(flowPool!));
      }
      const minted = await pool.query(
        `SELECT count(*)::integer AS tokens FROM exomem_oauth_access_tokens AS token
         JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = token.grant_id
         WHERE oauth_grant.tenant_id = $1`,
        [alice.tenantId]
      );
      assert.equal(minted.rows[0].tokens, 0);
    });

    it("answers unavailable, not an error, when the account's deletion begins while Home is calling", async () => {
      const alice = await owner();
      // The deletion commits after the session and cell checks, before the
      // mint, as one transaction: the tenant and its cell change together.
      __setExomemSqlForTests(async (strings, ...values) => {
        const result = await taggedSql(flowPool!)(strings, ...values);
        if (strings.join("").includes("exomem-cloud:home-serving-cell")) {
          const deletion = await pool.connect();
          try {
            await deletion.query("BEGIN");
            await deletion.query(
              "UPDATE exomem_tenants SET status = 'deletion_pending', desired_state = 'deleted' WHERE id = $1",
              [alice.tenantId]
            );
            await deletion.query(
              "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
              [alice.cellId]
            );
            await deletion.query("COMMIT");
          } finally {
            deletion.release();
          }
        }
        return result;
      });
      const cell = fakeCell(() => assert.fail("a deleting account gets no token to call with"));
      try {
        const levels = await getLevels(alice, cell.fetchCell);
        assert.equal(levels.status, 200);
        assert.deepEqual(await json(levels), {
          state: "unavailable",
          reason: "ACCOUNT_ACCESS_CLOSED",
        });
      } finally {
        __setExomemSqlForTests(taggedSql(flowPool!));
      }
      assert.equal(cell.calls.length, 0);
    });

    it("answers a stopped or starting cell as unavailable without minting a token or calling it", async () => {
      const stopped = await owner({ desired: "stopped" });
      const starting = await owner({ ready: false });
      const cell = fakeCell(() => assert.fail("a cell that cannot answer must not be called"));

      assert.deepEqual(await json(await getLevels(stopped, cell.fetchCell)), {
        state: "unavailable",
        reason: "CELL_STOPPED",
      });
      const live = await handleCloudHomeLiveRequest(
        browserRequest(starting, "GET", "/api/exomem/cloud/home/live"),
        { fetchCell: cell.fetchCell, env: ENV }
      );
      assert.deepEqual(await json(live), { state: "unavailable", reason: "CELL_NOT_READY" });
      const minted = await pool.query(
        `SELECT count(*)::integer AS tokens FROM exomem_oauth_access_tokens AS token
         JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = token.grant_id
         WHERE oauth_grant.tenant_id = ANY($1::uuid[])`,
        [[stopped.tenantId, starting.tenantId]]
      );
      assert.equal(minted.rows[0].tokens, 0);
    });

    it("reports a level as set when the change waited nearly the gateway's whole wait", async (t) => {
      const alice = await owner();
      // A tenth of the real times.
      const limit = AbortSignal.timeout.bind(AbortSignal);
      t.mock.method(AbortSignal, "timeout", (ms: number) => limit(ms / 10));
      const stored = { coding: "off", conversation: "balanced" };
      const cell = fakeCell((call) => {
        const change = call.arguments.change as { involvement: string } | undefined;
        if (change) stored.conversation = change.involvement;
        return memorySettings(stored);
      });
      const waiting = (async (url: string, init: RequestInit) => {
        if (String(init.body).includes('"change"')) {
          await delay((GATEWAY_WAIT_MS - 200) / 10, undefined, { signal: init.signal! });
        }
        return cell.fetchCell(url, init);
      }) as typeof fetch;
      const answer = await putLevel(alice, waiting, {
        context: "conversation",
        level: "light",
        expected_revision: "coding=off;conversation=balanced",
      });
      assert.equal(stored.conversation, "light");
      assert.equal(answer.status, 200);
    });

    it("writes a level over the levels it read, and answers a stale revision with the current levels", async () => {
      const alice = await owner();
      const stored = { coding: "off", conversation: "balanced" };
      const cell = fakeCell((call) => {
        const { change, reset, context } = call.arguments as {
          change?: { involvement: string };
          reset?: string[];
          context?: keyof typeof stored;
        };
        if (change) stored[context!] = change.involvement;
        if (reset) stored[context!] = "maximal";
        return memorySettings(stored);
      });
      const shown = await json(await getLevels(alice, cell.fetchCell));
      assert.deepEqual(shown, {
        state: "live",
        revision: "coding=off;conversation=balanced",
        writable: true,
        locked_by: null,
        levels: { coding: { level: "off" }, conversation: { level: "balanced" } },
      });

      const written = await putLevel(alice, cell.fetchCell, {
        context: "conversation",
        level: "light",
        expected_revision: shown.revision,
      });
      assert.equal(written.status, 200);
      const view = await json(written);
      assert.equal(view.revision, "coding=off;conversation=light");
      assert.deepEqual(view.levels, { coding: { level: "off" }, conversation: { level: "light" } });
      assert.deepEqual(
        cell.calls.map((call) => [call.tool, call.arguments]),
        [
          ["memory_settings", {}],
          ["memory_settings", {}],
          ["memory_settings", { change: { involvement: "light" }, context: "conversation" }],
        ]
      );

      const stale = await putLevel(alice, cell.fetchCell, {
        context: "conversation",
        level: "off",
        expected_revision: shown.revision,
      });
      assert.equal(stale.status, 409);
      const refusal = await json(stale);
      assert.equal((refusal.error as { code: string }).code, "PREFERENCE_CONFLICT");
      assert.equal((refusal.current as { revision: string }).revision, view.revision);
      assert.equal(stored.conversation, "light", "a stale write changes nothing");

      const cleared = await putLevel(alice, cell.fetchCell, {
        context: "conversation",
        level: null,
        expected_revision: view.revision,
      });
      assert.equal(cleared.status, 200);
      assert.deepEqual(cell.calls.at(-1)!.arguments, {
        reset: ["involvement"],
        context: "conversation",
      });
    });

    it("reads the levels also when the cell answers in the coding context", async () => {
      const alice = await owner();
      const cell = fakeCell(() => ({
        settings: [
          {
            name: "involvement",
            value: "light",
            applies: "coding",
            other_context: { conversation: "maximal" },
          },
        ],
      }));
      assert.deepEqual((await json(await getLevels(alice, cell.fetchCell))).levels, {
        coding: { level: "light" },
        conversation: { level: "maximal" },
      });
    });

    it("reads the cell's answer from an event stream, the way the cell's transport sends it", async () => {
      const alice = await owner();
      const cell = fakeCell((call) => {
        const id = JSON.parse(call.rawBody).id;
        const reply = {
          jsonrpc: "2.0",
          id,
          result: {
            isError: false,
            structuredContent: SETTINGS,
            content: [],
          },
        };
        // A progress notification may come first; only the message with the call's id answers it.
        const notice = {
          jsonrpc: "2.0",
          method: "notifications/message",
          params: { level: "info" },
        };
        // A resumable server may also send a priming event with no data first.
        return new Response(
          `id: 1\ndata:\n\nevent: message\ndata: ${JSON.stringify(notice)}\n\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`,
          { headers: { "content-type": "text/event-stream; charset=utf-8" } }
        );
      });

      const shown = await json(await getLevels(alice, cell.fetchCell));
      assert.equal(shown.state, "live");
      assert.equal(shown.revision, REVISION);
    });

    it("refuses a level write on a read-only cell before calling the cell, and shows the switch locked", async () => {
      const alice = await owner({ desired: "read_only" });
      const cell = fakeCell(() => SETTINGS);

      const shown = await json(await getLevels(alice, cell.fetchCell));
      assert.equal(shown.writable, false);
      assert.equal(shown.locked_by, "read_only");
      const refused = await putLevel(alice, cell.fetchCell, {
        context: "coding",
        level: null,
        expected_revision: REVISION,
      });
      assert.equal(refused.status, 409);
      assert.equal(((await json(refused)).error as { code: string }).code, "CLOUD_CELL_READ_ONLY");
      assert.equal(
        cell.calls.some((call) => Object.keys(call.arguments as object).length > 0),
        false,
        "a read-only cell receives no level write"
      );
    });

    it("passes the refusal of an operator override on as 409, with the levels in use", async () => {
      const alice = await owner();
      const cell = fakeCell((call) =>
        "change" in (call.arguments as object)
          ? { error: { code: "PREFERENCE_OPERATOR_OVERRIDE" } }
          : SETTINGS
      );
      const refused = await putLevel(alice, cell.fetchCell, {
        context: "coding",
        level: "maximal",
        expected_revision: REVISION,
      });
      assert.equal(refused.status, 409);
      const refusal = await json(refused);
      assert.equal((refusal.error as { code: string }).code, "PREFERENCE_OPERATOR_OVERRIDE");
      assert.equal((refusal.current as { revision: string }).revision, REVISION);
    });

    it("passes only content-free activity and valid actor IDs, and keeps a zero note count", async () => {
      const alice = await owner();
      const cell = fakeCell(() => ({
        contract_version: "1",
        section: "activity",
        activity: {
          since: "2026-10-12T08:00:00Z",
          as_of: "2026-10-12T09:00:00Z",
          note_count: 0,
          events: [
            {
              app_id: "00000000-0000-4000-8000-000000000001",
              client: "claude-ai",
              action: "recalled",
              items: 5,
              at: "2026-10-12T08:59:30Z",
              query: "a private question",
            },
            {
              app_id: "a private actor label",
              client: "private note: an example recovery phrase",
              action: "saved",
              items: 1,
              at: "2026-10-12T08:59:00Z",
            },
            { client: "codex", action: "recalled", items: 1, at: "2026-10-12T08:58:00Z" },
          ],
        },
      }));
      const response = await handleCloudHomeLiveRequest(
        browserRequest(alice, "GET", "/api/exomem/cloud/home/live"),
        { fetchCell: cell.fetchCell, env: ENV }
      );
      assert.deepEqual(await json(response), {
        state: "live",
        since: "2026-10-12T08:00:00Z",
        as_of: "2026-10-12T09:00:00Z",
        note_count: 0,
        events: [
          {
            app_id: "00000000-0000-4000-8000-000000000001",
            client: "claude-ai",
            action: "recalled",
            items: 5,
            at: "2026-10-12T08:59:30Z",
          },
          // Not a client family, so possibly content: it arrives as an unknown client.
          { app_id: null, client: null, action: "saved", items: 1, at: "2026-10-12T08:59:00Z" },
          { client: "codex", action: "recalled", items: 1, at: "2026-10-12T08:58:00Z" },
        ],
      });
      assert.equal(cell.calls[0]!.tool, "read_instructions");
      assert.deepEqual(cell.calls[0]!.arguments, { profile: "compact", section: "activity" });
    });

    it("leaves the owner's own reading in Home out of what the apps did", async () => {
      const alice = await owner();
      let events: unknown[] = [];
      const live = async () => {
        const cell = fakeCell(() => ({
          section: "activity",
          activity: {
            since: "2026-10-12T08:00:00Z",
            as_of: "2026-10-12T09:00:00Z",
            note_count: 3,
            events,
          },
        }));
        const response = await handleCloudHomeLiveRequest(
          browserRequest(alice, "GET", "/api/exomem/cloud/home/live"),
          { fetchCell: cell.fetchCell, env: ENV }
        );
        return (await json(response)) as {
          events: { app_id: string; action: string }[];
          home_reads?: boolean;
        };
      };
      // Home's first call makes its own login; the memory server names that one in its events.
      assert.equal((await live()).home_reads, undefined);
      const { rows } = await pool.query("SELECT id FROM exomem_oauth_grants WHERE tenant_id = $1", [
        alice.tenantId,
      ]);
      assert.equal(rows.length, 1);
      const another = "00000000-0000-4000-8000-000000000001";
      events = [rows[0].id, another].map((app_id) => ({
        app_id,
        client: "other",
        action: "recalled",
        items: 25,
        at: "2026-10-12T08:59:30Z",
      }));
      // What the owner saves in Home stays: Overview names the last save from this list.
      events.push({ ...(events[0] as object), action: "saved", items: 1 });
      const answer = await live();
      assert.deepEqual(
        answer.events.map(({ app_id, action }) => [app_id, action]),
        [
          [another, "recalled"],
          [rows[0].id, "saved"],
        ]
      );
      assert.equal(answer.home_reads, true);
    });

    it("reports an older image as outdated and an unanswered call as unreachable, never as empty", async () => {
      const alice = await owner();
      const olderImage = fakeCell((call) =>
        call.tool === "read_instructions"
          ? Response.json({
              jsonrpc: "2.0",
              id: JSON.parse(call.rawBody).id,
              result: { isError: true, content: [{ type: "text", text: "unknown section" }] },
            })
          : { settings: [{ name: "notices", value: {} }] }
      );
      const live = await handleCloudHomeLiveRequest(
        browserRequest(alice, "GET", "/api/exomem/cloud/home/live"),
        { fetchCell: olderImage.fetchCell, env: ENV }
      );
      assert.deepEqual(await json(live), { state: "unavailable", reason: "CELL_OUTDATED" });
      assert.deepEqual(await json(await getLevels(alice, olderImage.fetchCell)), {
        state: "unavailable",
        reason: "CELL_OUTDATED",
      });

      const silent = (async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as unknown as typeof fetch;
      assert.deepEqual(await json(await getLevels(alice, silent)), {
        state: "unavailable",
        reason: "CELL_UNREACHABLE",
      });
      const refusedWrite = await putLevel(alice, silent, {
        context: "coding",
        level: "light",
        expected_revision: REVISION,
      });
      assert.equal(refusedWrite.status, 503);
    });

    it("shows the releases after the owner's dismissal and no later than the version the cell runs", async () => {
      const alice = await owner();
      await pool.query(
        "UPDATE exomem_tenants SET whats_new_dismissed_version = '1.9.0' WHERE id = $1",
        [alice.tenantId]
      );
      const cell = whatsNewCell("1.10.0", [
        { version: "1.11.0", released_on: "2026-11-27", notes: ["Not running yet."] },
        {
          version: "1.10.0",
          released_on: "2026-11-26",
          notes: ["Search finds more.", "Faster saves."],
          items: [
            { title: "Better search", text: "Search finds more.", group: "find" },
            { title: null, text: "Faster saves.", group: null },
          ],
        },
        { version: "1.9.0", released_on: "2026-11-20", notes: ["Already dismissed."] },
      ]);
      assert.deepEqual(await getWhatsNew(alice, cell.fetchCell), {
        state: "live",
        version: "1.10.0",
        releases: [
          {
            version: "1.10.0",
            released_on: "2026-11-26",
            notes: [
              { title: "Better search", text: "Search finds more.", group: "find" },
              { title: null, text: "Faster saves." },
            ],
          },
        ],
      });
      assert.equal(cell.calls.length, 1);
      assert.equal(cell.calls[0]!.tool, "read_instructions");
      assert.deepEqual(cell.calls[0]!.arguments, { profile: "compact", section: "whats_new" });
    });

    it("shows an owner with no dismissal only releases dated after the day the cell was created", async () => {
      const alice = await owner();
      // 23:30 UTC: the creation day is the UTC day whatever zone the database session uses.
      await pool.query(
        "UPDATE exomem_cloud_cells SET created_at = '2026-11-20T23:30:00Z' WHERE cell_id = $1",
        [alice.cellId]
      );
      const cell = whatsNewCell("1.3.0", [
        { version: "1.3.0", released_on: "2026-11-21", notes: ["After the cell was made."] },
        { version: "1.2.0", released_on: "2026-11-20", notes: ["On the day it was made."] },
        { version: "1.1.0", released_on: "2026-11-19", notes: ["Before the cell."] },
      ]);
      const view = await getWhatsNew(alice, cell.fetchCell);
      assert.deepEqual(
        (view.releases as CellRelease[]).map((release) => release.version),
        ["1.3.0"]
      );
    });

    it("shows no section, and no error, for an older image or a cell that does not answer", async () => {
      const alice = await owner();
      const olderImage = fakeCell((call) =>
        Response.json({
          jsonrpc: "2.0",
          id: JSON.parse(call.rawBody).id,
          result: { isError: true, content: [{ type: "text", text: "unknown section" }] },
        })
      );
      assert.deepEqual(await getWhatsNew(alice, olderImage.fetchCell), {
        state: "unavailable",
        reason: "CELL_OUTDATED",
      });
      const silent = (async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as unknown as typeof fetch;
      assert.deepEqual(await getWhatsNew(alice, silent), {
        state: "unavailable",
        reason: "CELL_UNREACHABLE",
      });
    });

    it("records the version Home rendered, keeps the higher one against a stale tab, and touches only the owner's row", async () => {
      const alice = await owner();
      const bob = await owner();
      const cell = whatsNewCell("1.3.0", [
        { version: "1.3.0", released_on: "2026-11-26", notes: ["A new note."] },
      ]);
      await pool.query(
        "UPDATE exomem_cloud_cells SET created_at = '2026-01-01T00:00:00Z' WHERE cell_id = $1",
        [alice.cellId]
      );
      assert.equal(((await getWhatsNew(alice, cell.fetchCell)).releases as unknown[]).length, 1);

      assert.equal((await dismissWhatsNew(alice, { version: "1.3.0" })).status, 200);
      assert.equal(await dismissedVersion(alice), "1.3.0");
      assert.deepEqual((await getWhatsNew(alice, cell.fetchCell)).releases, []);
      assert.equal(await dismissedVersion(bob), null);

      // A tab that still shows 1.2.0 posts late.
      assert.equal((await dismissWhatsNew(alice, { version: "1.2.0" })).status, 200);
      assert.equal(await dismissedVersion(alice), "1.3.0");
      // 1.10.0 is newer than 1.3.0 by number, though older by text.
      assert.equal((await dismissWhatsNew(alice, { version: "1.10.0" })).status, 200);
      assert.equal(await dismissedVersion(alice), "1.10.0");

      // Tabs that post together leave the highest, in whatever order the database sees them.
      await Promise.all(
        ["1.4.0", "1.12.0", "1.5.0", "1.11.0"].map((version) => dismissWhatsNew(bob, { version }))
      );
      assert.equal(await dismissedVersion(bob), "1.12.0");
    });

    it("refuses a dismissal that is not a release version or has no CSRF proof, and stores nothing", async () => {
      const alice = await owner();
      for (const body of [
        { version: "v1.3.0" },
        { version: "1.3" },
        { version: "1.3.0", extra: 1 },
      ]) {
        assert.equal((await dismissWhatsNew(alice, body)).status, 400, JSON.stringify(body));
      }
      const withoutProof = new Request("https://app.example.test/api/exomem/cloud/home/whats-new", {
        method: "POST",
        headers: {
          cookie: `exomem_session=${alice.cookie}; exomem_csrf=${alice.csrf}`,
          origin: "https://app.example.test",
          host: "app.example.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: "1.3.0" }),
      });
      assert.equal((await handleCloudHomeWhatsNewRequest(withoutProof, { env: ENV })).status, 403);
      assert.equal(await dismissedVersion(alice), null);
    });

    it("keeps the first-party client out of client slots and out of browser authorization", async () => {
      const home = await pool.query(
        "SELECT client_id, enabled FROM exomem_oauth_clients WHERE admission_mode = 'first_party'"
      );
      assert.deepEqual(home.rows, [{ client_id: "exomem-cloud-home", enabled: true }]);
      assert.equal(await resolveApprovedCloudOAuthClient("exomem-cloud-home"), null);
      const cli = await pool.query(
        "SELECT client_name FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
      );
      assert.equal(cli.rows[0].client_name, "Exomem CLI");

      // Fill the operator partition to its last free slot; the Home client is not counted.
      const counted = await pool.query(
        "SELECT count(*)::integer AS used FROM exomem_oauth_clients WHERE NOT auto_registered AND admission_mode IN ('pinned', 'cimd')"
      );
      for (let index = counted.rows[0].used; index < 95; index += 1) {
        await pool.query(
          `INSERT INTO exomem_oauth_clients (client_id, admission_mode, redirect_uris, redirect_uris_digest)
           VALUES ($1, 'pinned', '["http://127.0.0.1/cb"]'::jsonb,
                   digest(convert_to('["http://127.0.0.1/cb"]'::jsonb::text, 'utf8'), 'sha256'))`,
          [`operator-slot-${index}`]
        );
      }
      const last = await pool.query(
        "SELECT exomem_oauth_client_partition_available('one-more-operator-client', false) AS free"
      );
      assert.equal(last.rows[0].free, true);
    });

    it("stops migration 0066 when an ordinary client already holds the Home client id", async () => {
      const migrationRoot = await mkdtemp(join(tmpdir(), "cloud-home-seed-"));
      const upgradeSchema = `cloud_home_seed_${randomUUID().replaceAll("-", "")}`;
      const admin = new Pool({ connectionString: databaseUrl });
      let upgrade: Pool | undefined;
      try {
        for (const file of await readdir("migrations")) {
          if (file.endsWith(".sql") && file < "0066")
            await cp(join("migrations", file), join(migrationRoot, file));
        }
        await admin.query(`CREATE SCHEMA "${upgradeSchema}"`);
        const url = new URL(databaseUrl!);
        url.searchParams.set("options", `-c search_path=${upgradeSchema},public`);
        await applyMigrations({ databaseUrl: url.toString(), migrationsDir: migrationRoot });
        upgrade = new Pool({ connectionString: url.toString() });
        await upgrade.query(
          `INSERT INTO exomem_oauth_clients (client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest, client_name)
           VALUES ('exomem-cloud-home', 'pinned', true, '["http://127.0.0.1/callback"]'::jsonb,
                   digest(convert_to('["http://127.0.0.1/callback"]'::jsonb::text, 'utf8'), 'sha256'),
                   'Legacy tool')`
        );
        await cp(
          "migrations/0066_exomem_cloud_home_and_exports.sql",
          join(migrationRoot, "0066_exomem_cloud_home_and_exports.sql")
        );

        await assert.rejects(
          applyMigrations({ databaseUrl: url.toString(), migrationsDir: migrationRoot }),
          /exomem-cloud-home belongs to an ordinary OAuth client/
        );
        const kept = await upgrade.query(
          "SELECT admission_mode, enabled, client_name FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-home'"
        );
        assert.deepEqual(kept.rows, [
          { admission_mode: "pinned", enabled: true, client_name: "Legacy tool" },
        ]);
        const recorded = await upgrade.query(
          "SELECT count(*)::integer AS applied FROM schema_migrations WHERE version LIKE '0066%'"
        );
        assert.equal(recorded.rows[0].applied, 0);
      } finally {
        await upgrade?.end();
        await admin.query(`DROP SCHEMA IF EXISTS "${upgradeSchema}" CASCADE`);
        await admin.end();
        await rm(migrationRoot, { recursive: true, force: true });
      }
    });

    it("is absent while its release flag is off", async () => {
      const alice = await owner();
      const response = await handleCloudHomeLevelsRequest(
        browserRequest(alice, "GET", "/api/exomem/cloud/home/levels"),
        { env: { ...ENV, EXOMEM_CLOUD_HOME_CHANNEL_ENABLED: undefined } }
      );
      assert.equal(response.status, 404);
      const notes = await handleCloudHomeWhatsNewRequest(
        browserRequest(alice, "GET", "/api/exomem/cloud/home/whats-new"),
        { env: { ...ENV, EXOMEM_CLOUD_HOME_CHANNEL_ENABLED: undefined } }
      );
      assert.equal(notes.status, 404);
    });

    it("reads one import's filing on the session's own cell; an older cell's refusal offers the assistant prompt", async () => {
      const alice = await owner();
      const importId = randomUUID();
      // The settled record as Home passes it on; the cell's reply adds the agents' text.
      const shown = {
        state: "done",
        as_of: "2026-11-25T10:00:00Z",
        progress: {
          total: 40,
          filed: 37,
          skipped_duplicates: 1,
          failed: 0,
          left_out: 2,
          remaining: 0,
        },
        left_out: {
          by_reason: { ineligible: 2 },
          items: [
            { path: "Takeout/setup.exe", code: "ineligible" },
            { path: "Takeout/tool.dmg", code: "ineligible" },
          ],
          truncated: false,
          files: 2,
        },
        exports: [
          {
            format: "chatgpt",
            label: "ChatGPT",
            item_names: { one: "conversation", other: "conversations" },
            items: 30,
            in_vault: 30,
            failed: 0,
            skipped: 0,
            reading: false,
            partial: false,
          },
        ],
        stop: null,
        needs: [],
        rate: null,
      };
      const record = {
        ...shown,
        person: [{ need: "review_residual", text: "2 files stay staged in _Imports/…" }],
      };
      const filing = (cell: ReturnType<typeof fakeCell>, id: string = importId) =>
        handleCloudHomeFilingRequest(
          browserRequest(alice, "GET", `/api/exomem/cloud/home/filing/${id}`),
          id,
          { fetchCell: cell.fetchCell, env: ENV }
        );

      const current = fakeCell(() => record);
      const live = await filing(current);
      assert.equal(live.status, 200);
      assert.deepEqual(await json(live), { state: "live", filing: shown });
      // A cell serves only its public tools: the read goes through its read door.
      assert.equal(current.calls[0]!.tool, "inspect_memory");
      assert.deepEqual(current.calls[0]!.arguments, {
        operation: "imports.status",
        arguments: { path: `_Imports/${importId}`, view: "filing" },
      });
      assert.equal(current.calls[0]!.routedTenantId, alice.tenantId);

      // A cell from before the doors refuses the tool; a later one without the filer refuses
      // the view. Both offer the assistant prompt.
      const beforeDoors = fakeCell(
        (call) =>
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: JSON.parse(call.rawBody).id,
              result: { isError: true, content: [{ type: "text", text: "Unknown tool" }] },
            }),
            { headers: { "content-type": "application/json" } }
          )
      );
      assert.deepEqual(await json(await filing(beforeDoors)), { state: "not_offered" });
      const withoutFiler = fakeCell(() => ({
        error: { code: "IMPORT_REQUEST_INVALID", message: "unknown status view" },
      }));
      assert.deepEqual(await json(await filing(withoutFiler)), { state: "not_offered" });

      // A refusal of the arguments still offers the prompt, but a contract break must show in
      // the log: one line with the code alone.
      const argumentLog: unknown[] = [];
      const argumentWarn = mock.method(console, "warn", (line: unknown) => argumentLog.push(line));
      try {
        const refusesArguments = fakeCell(() => ({
          error: { code: "INVALID_ARGUMENT", message: "view must be one of summary, full" },
        }));
        assert.deepEqual(await json(await filing(refusesArguments)), { state: "not_offered" });
      } finally {
        argumentWarn.mock.restore();
      }
      assert.deepEqual(argumentLog, [
        {
          event: "exomem_cloud_home_call_unavailable",
          tool: "inspect_memory",
          reason: "NOT_OFFERED",
          detail: "INVALID_ARGUMENT",
        },
      ]);

      // A record of another shape comes from a cell that files by itself: unreadable, not older.
      // Its log line names the failure only, never a path or label from the record.
      const warnings: unknown[] = [];
      const warn = mock.method(console, "warn", (line: unknown) => warnings.push(line));
      try {
        const drifted = fakeCell(() => ({ ...record, progress: { filed: "Takeout/setup.exe" } }));
        assert.deepEqual(await json(await filing(drifted)), {
          state: "unavailable",
          reason: "FILING_UNREADABLE",
        });
      } finally {
        warn.mock.restore();
      }
      assert.equal(warnings.length, 1);
      assert.ok(!JSON.stringify(warnings).includes("Takeout"));

      // Only an import ID becomes a stage path; nothing else reaches the cell.
      const probe = fakeCell(() => record);
      assert.equal((await filing(probe, "../_Schema")).status, 400);
      assert.equal(probe.calls.length, 0);
    });

    it("wakes an import's filer under the session's login with a checked request, and passes on its record", async () => {
      const alice = await owner();
      const importId = randomUUID();
      const record = {
        state: "working",
        as_of: "2026-11-25T10:00:00Z",
        progress: null,
        left_out: null,
        stop: null,
        needs: [],
        rate: null,
      };
      const cell = fakeCell(() => record);
      const wake = (request: Request) =>
        handleCloudHomeFilingRequest(request, importId, { fetchCell: cell.fetchCell, env: ENV });
      const path = `/api/exomem/cloud/home/filing/${importId}`;

      const woken = await wake(browserRequest(alice, "POST", path, {}));
      assert.equal(woken.status, 200);
      // This record comes from a cell that does not count app exports yet.
      assert.deepEqual(await json(woken), { state: "live", filing: { ...record, exports: [] } });
      assert.equal(cell.calls[0]!.tool, "manage_memory");
      assert.deepEqual(cell.calls[0]!.arguments, {
        operation: "imports.file",
        arguments: { path: `_Imports/${importId}`, wait: false },
      });
      assert.equal(cell.calls[0]!.routedTenantId, alice.tenantId);

      // A wake without the page's CSRF token never reaches the cell.
      const forged = browserRequest(alice, "POST", path, {});
      forged.headers.delete("x-exomem-csrf");
      assert.equal((await wake(forged)).status, 403);
      assert.equal(cell.calls.length, 1);
    });
  });

  describe("viewer", () => {
    const viewerEnv = { ...ENV, EXOMEM_CLOUD_VIEWER_ENABLED: "true" };
    const emptyMap = {
      state: "complete",
      available: true,
      reason: null,
      observed_at: "2026-10-15T00:00:00Z",
      nodes: [],
      edges: [],
      vocabulary: [],
      counts: {
        eligible_nodes: 0,
        eligible_edges: 0,
        observed_nodes: 0,
        observed_edges: 0,
        drawn_nodes: 0,
        drawn_edges: 0,
      },
      ranking_complete: true,
      truncation: [],
    };

    it("binds the fixed map operation to the session's actual tenant", async () => {
      const alice = await owner();
      const bob = await owner();
      const relation = { instance: "registry-a", definition_key: "vault.checks" };
      const populatedMap = {
        ...emptyMap,
        nodes: ["source", "target"].map((key) => ({
          node_key: `file:${key}.md`,
          kind: "file",
          path: `${key}.md`,
          title: key,
          source_hash: key,
          incoming_edges: key === "target" ? 1 : 0,
          memory_ref: null,
          page_type: "insight",
          origin_date: "2026-09-01",
          updated_date: null,
        })),
        edges: [
          {
            edge_key: "edge-a",
            src_key: "file:source.md",
            dst_key: "file:target.md",
            relation_type: "vault.checks",
            source_path: "source.md",
            relation_identity: relation,
          },
        ],
        vocabulary: [
          {
            ...relation,
            description: "Checks the target",
            family: "testing",
            direction: "directed",
            presentation_role: "future_renderer_role",
          },
        ],
        counts: {
          eligible_nodes: 2,
          eligible_edges: 1,
          observed_nodes: 2,
          observed_edges: 1,
          drawn_nodes: 2,
          drawn_edges: 1,
        },
      };
      const cell = fakeCell(() => ({ result: populatedMap }));
      const response = await handleCloudViewerRequest(
        browserRequest(alice, "POST", "/api/exomem/cloud/viewer/map", {}),
        "map",
        { fetchCell: cell.fetchCell, env: viewerEnv }
      );
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control")!, /no-store/);
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.deepEqual(await json(response), {
        tenantId: alice.tenantId,
        state: "live",
        value: populatedMap,
      });
      assert.equal(cell.calls[0]!.routedTenantId, alice.tenantId);
      assert.notEqual(cell.calls[0]!.routedTenantId, bob.tenantId);
      assert.equal(cell.calls[0]!.firstParty, true);
      assert.equal(cell.calls[0]!.tool, "inspect_memory");
      assert.deepEqual(cell.calls[0]!.arguments, {
        operation: "graph.map",
        arguments: { max_nodes: 200, max_edges: 400 },
      });
    });

    it("refuses a changed tenant binding before minting a token or contacting a cell", async () => {
      const alice = await owner();
      const bob = await owner();
      const cell = fakeCell(() => ({ result: emptyMap }));
      const response = await handleCloudViewerRequest(
        browserRequest(alice, "POST", "/api/exomem/cloud/viewer/map", { tenantId: bob.tenantId }),
        "map",
        { fetchCell: cell.fetchCell, env: viewerEnv }
      );
      assert.equal(response.status, 403);
      assert.equal(cell.calls.length, 0);
      const tokens = await pool.query(
        "SELECT count(*)::int AS total FROM exomem_oauth_access_tokens AS token JOIN exomem_oauth_grants AS grant_row ON grant_row.id=token.grant_id WHERE grant_row.tenant_id=$1",
        [alice.tenantId]
      );
      assert.equal(tokens.rows[0].total, 0);
    });

    it("retains Origin and CSRF checks and refuses browser-selected tools", async () => {
      const alice = await owner();
      const cell = fakeCell(() => ({ result: emptyMap }));
      for (const kind of ["origin", "csrf", "tool"] as const) {
        const request = browserRequest(
          alice,
          "POST",
          "/api/exomem/cloud/viewer/map",
          kind === "tool" ? { tool: "remember" } : {}
        );
        if (kind === "origin") request.headers.set("origin", "https://foreign.example.test");
        if (kind === "csrf") request.headers.delete("x-exomem-csrf");
        const response = await handleCloudViewerRequest(request, "map", {
          fetchCell: cell.fetchCell,
          env: viewerEnv,
        });
        assert.equal(response.status, kind === "tool" ? 400 : 403);
      }
      assert.equal(cell.calls.length, 0);
    });

    it("searches with the listed tool and returns only the declared search fields", async () => {
      const alice = await owner();
      const ref = "evermatter://memory/00000000-0000-4000-8000-000000000001";
      // The compact answer of the memory server's public search, with invented notes.
      const cell = fakeCell(() => ({
        result: {
          user_summary: "Found 3 matches; more may match.",
          hits: [
            { id: "abcdefg.hjkm", type: "insight", title: "Example", updated: "", ref },
            { id: "bcdefgh.jkmn", type: "note", title: "Short name only", excerpt: "A line." },
            { path: "Notes/unreadable.md", title: "", updated: "" },
          ],
          more_may_match: true,
          continuation: "next-page",
          notice: "Not everything was searched.",
          next_action: { state: "more_results", say: "Call again." },
          store: { kind: "cloud", name: "Example", vault_id: "example" },
        },
      }));
      const response = await handleCloudViewerRequest(
        browserRequest(alice, "POST", "/api/exomem/cloud/viewer/search", {
          tenantId: alice.tenantId,
          query: "release plan",
          continuation: "previous-page",
        }),
        "search",
        { fetchCell: cell.fetchCell, env: viewerEnv }
      );
      assert.equal(response.status, 200);
      assert.deepEqual((await json(response)).value, {
        hits: [
          { ref, title: "Example", excerpt: null },
          { ref: "bcdefgh.jkmn", title: "Short name only", excerpt: "A line." },
          { ref: "Notes/unreadable.md", title: null, excerpt: null },
        ],
        continuation: "next-page",
        partial: true,
        cutOff: false,
      });
      assert.equal(cell.calls[0]!.tool, "search_memory");
      assert.deepEqual(cell.calls[0]!.arguments, {
        query: "release plan",
        limit: 20,
        detail: "compact",
        deep: false,
        more: "previous-page",
        options: { graph_enrich: false },
      });
    });

    it("tells a complete search from one that changed or was cut off", async () => {
      const alice = await owner();
      const answers = [
        [
          { hits: [{ withheld: true, level: 1 }] },
          { continuation: null, partial: true, cutOff: false },
        ],
        [{ hits: [] }, { continuation: null, partial: false, cutOff: false }],
        [
          { hits: [], more_may_match: false },
          { continuation: null, partial: false, cutOff: false },
        ],
        [
          { hits: [], more_may_match: true, continuation: "next" },
          { continuation: "next", partial: false, cutOff: false },
        ],
        // The ranking's end: more may match, but no further page exists.
        [
          { hits: [], more_may_match: true, offset: 80 },
          { continuation: null, partial: false, cutOff: true },
        ],
        [
          { hits: [], more_may_match: false, list_changed: true },
          { continuation: null, partial: true, cutOff: false },
        ],
      ] as const;
      for (const [result, shown] of answers) {
        const response = await handleCloudViewerRequest(
          browserRequest(alice, "POST", "/api/exomem/cloud/viewer/search", {
            tenantId: alice.tenantId,
            query: "finding",
          }),
          "search",
          { fetchCell: fakeCell(() => ({ result })).fetchCell, env: viewerEnv }
        );
        assert.equal(response.status, 200);
        assert.deepEqual((await json(response)).value, { hits: [], ...shown });
      }
    });

    it("reports a refused search, or a result without a page, as unavailable", async () => {
      const alice = await owner();
      for (const result of [
        { error: { code: "INVALID_CONTINUATION", message: "Start again." } },
        { hits: [{ title: "No page" }] },
      ]) {
        const response = await handleCloudViewerRequest(
          browserRequest(alice, "POST", "/api/exomem/cloud/viewer/search", {
            tenantId: alice.tenantId,
            query: "finding",
          }),
          "search",
          { fetchCell: fakeCell(() => ({ result })).fetchCell, env: viewerEnv }
        );
        assert.equal(response.status, 503);
        assert.deepEqual(await json(response), { tenantId: alice.tenantId, state: "unavailable" });
      }
    });

    it("reads the chosen page through the same owner-bound channel, in full or its first part", async () => {
      const alice = await owner();
      const page = {
        title: "Example",
        id: "abcdefg.hjkm",
        path: "Knowledge Base/Notes/example.md",
        body: "# Example\n\nA note.",
        frontmatter: { summary: "In short.", private_field: "not for the page" },
        content_hash: "example-hash",
      };
      let answer: Record<string, unknown> = page;
      const cell = fakeCell(() => answer);
      const read = async () => {
        const response = await handleCloudViewerRequest(
          browserRequest(alice, "POST", "/api/exomem/cloud/viewer/read", {
            tenantId: alice.tenantId,
            ref: page.id,
          }),
          "read",
          { fetchCell: cell.fetchCell, env: viewerEnv }
        );
        return { status: response.status, body: await json(response) };
      };
      const shown = {
        path: page.path,
        title: "Example",
        summary: "In short.",
        notes: null,
        notesCut: false,
        body: page.body,
        leftOut: null,
      };
      const whole = await read();
      assert.equal(whole.status, 200);
      assert.deepEqual(whole.body.value, shown);
      assert.equal(cell.calls[0]!.routedTenantId, alice.tenantId);
      assert.equal(cell.calls[0]!.tool, "read_page");
      assert.deepEqual(cell.calls[0]!.arguments, {
        page: page.id,
        part: "text",
        options: { include_raw: false },
      });

      // A long extracted text comes in parts, without the page's path and hash.
      const part = { ...page, path: undefined, content_hash: undefined };
      answer = {
        ...part,
        body_truncated: true,
        window: { offset: 0, next_offset: 19, total_chars: 40, part: 1, parts: 1 },
        notes: "A description.",
        notes_cut: "Longer than shown.",
      };
      assert.deepEqual((await read()).body.value, {
        ...shown,
        path: null,
        notes: "A description.",
        notesCut: true,
        leftOut: "later_parts",
      });

      // A rule can release an excerpt only, cut or whole: no path, frontmatter or further part.
      for (const body_truncated of [true, false]) {
        answer = {
          title: "Example",
          id: page.id,
          body: "An excerpt.",
          body_truncated,
          release_level: 5,
        };
        assert.deepEqual((await read()).body.value, {
          ...shown,
          path: null,
          summary: null,
          body: "An excerpt.",
          leftOut: "all_but_excerpt",
        });
      }

      // A picture's page keeps its recognised text and leaves out the details of the reading.
      answer = { ...part, id: undefined, readings_note: "Left out." };
      assert.deepEqual((await read()).body.value, { ...shown, path: null, leftOut: "readings" });

      // A reply that leaves the text out is not an empty note.
      answer = { ...page, body: undefined };
      assert.equal((await read()).status, 503);
    });

    it("preserves partial totals and never reports an unavailable map as empty", async () => {
      const alice = await owner();
      let answer = {
        ...emptyMap,
        state: "partial",
        ranking_complete: false,
        counts: { ...emptyMap.counts, eligible_nodes: null, eligible_edges: null },
      };
      const cell = fakeCell(() => ({ result: answer }));
      const call = () =>
        handleCloudViewerRequest(
          browserRequest(alice, "POST", "/api/exomem/cloud/viewer/map", {}),
          "map",
          { fetchCell: cell.fetchCell, env: viewerEnv }
        );
      const partial = await call();
      assert.equal(partial.status, 200);
      assert.deepEqual((await json(partial)).value, answer);
      answer = { ...answer, state: "unavailable", available: false };
      const unavailable = await call();
      assert.equal(unavailable.status, 503);
      assert.deepEqual(await json(unavailable), { tenantId: alice.tenantId, state: "unavailable" });
    });

    it("rejects a dangling edge before it can crash graph placement", async () => {
      const alice = await owner();
      const cell = fakeCell(() => ({
        result: {
          ...emptyMap,
          edges: [
            {
              edge_key: "edge-a",
              src_key: "file:missing.md",
              dst_key: "file:other.md",
              relation_type: "links_to",
              source_path: "missing.md",
              relation_identity: { instance: "core", definition_key: "links_to" },
            },
          ],
          counts: { ...emptyMap.counts, eligible_edges: 1, observed_edges: 1, drawn_edges: 1 },
        },
      }));
      const response = await handleCloudViewerRequest(
        browserRequest(alice, "POST", "/api/exomem/cloud/viewer/map", {}),
        "map",
        { fetchCell: cell.fetchCell, env: viewerEnv }
      );
      assert.equal(response.status, 503);
      assert.deepEqual(await json(response), { tenantId: alice.tenantId, state: "unavailable" });
    });

    it("cancels an oversized cell answer instead of returning truncated content", async () => {
      const alice = await owner();
      let cancelled = false;
      const cell = fakeCell(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(1024 * 1024 + 1));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "application/json" } }
          )
      );
      const response = await handleCloudViewerRequest(
        browserRequest(alice, "POST", "/api/exomem/cloud/viewer/read", {
          tenantId: alice.tenantId,
          ref: "Knowledge Base/Notes/example.md",
        }),
        "read",
        { fetchCell: cell.fetchCell, env: viewerEnv }
      );
      assert.equal(response.status, 503);
      assert.equal(cancelled, true);
      assert.deepEqual(await json(response), { tenantId: alice.tenantId, state: "unavailable" });
    });
  });

  describe("library collections", () => {
    const env = {
      ...ENV,
      EXOMEM_CLOUD_LIBRARY_ENABLED: "true",
      EXOMEM_CLOUD_COLLECTIONS_ENABLED: "true",
    };
    const id = "00000000-0000-4000-8000-00000000c0de";
    const read = async (
      reader: Owner,
      operation: "list" | "fields" | "rows" | "groups" | "number",
      body: Record<string, unknown>,
      reply: unknown = {},
      used: Record<string, string> = env
    ) => {
      const cell = fakeCell(() => reply);
      const response = await handleCloudCollectionsRequest(
        browserRequest(reader, "POST", `/api/exomem/cloud/collections/${operation}`, body),
        operation,
        { fetchCell: cell.fetchCell, env: used }
      );
      return { status: response.status, body: await json(response), calls: cell.calls };
    };

    it("waits longer for a list than for a page", async (t) => {
      const alice = await owner();
      const timeout = t.mock.method(AbortSignal, "timeout");
      const longest = () => {
        const waits = timeout.mock.calls.map((call) => call.arguments[0]!);
        timeout.mock.resetCalls();
        return Math.max(...waits);
      };
      await read(alice, "list", { of: "collections" }, { collections: [] });
      assert.equal(longest(), HOME_LIBRARY_MS);
      for (const [handle, operation, path, body] of [
        [handleCloudLibraryRequest, "pages", "library/pages", { view: { of: "newest" } }],
        [
          handleCloudViewerRequest,
          "read",
          "viewer/read",
          { tenantId: alice.tenantId, ref: "Knowledge Base/Notes/example.md" },
        ],
      ] as const) {
        await (handle as (...of: unknown[]) => Promise<Response>)(
          browserRequest(alice, "POST", `/api/exomem/cloud/${path}`, body),
          operation,
          {
            fetchCell: fakeCell(() => ({})).fetchCell,
            env: { ...env, EXOMEM_CLOUD_VIEWER_ENABLED: "true" },
          }
        );
        assert.equal(longest(), operation === "pages" ? HOME_LIBRARY_MS : HOME_CALL_MS, operation);
      }
    });

    it("stays off where only Library is on, and needs Library", async () => {
      const alice = await owner();
      const bob = await owner();
      const both = `${alice.tenantId}, ${bob.tenantId}`;
      const list = { collections: [] };
      for (const [library, collections, aliceSees, bobSees] of [
        ["true", undefined, 404, 404],
        ["true", "false", 404, 404],
        [both, alice.tenantId, 200, 404],
        ["false", "true", 404, 404],
        [bob.tenantId, both, 404, 200],
      ] as const) {
        const used: Record<string, string> = { ...ENV, EXOMEM_CLOUD_LIBRARY_ENABLED: library };
        if (collections) used.EXOMEM_CLOUD_COLLECTIONS_ENABLED = collections;
        for (const [reader, status] of [
          [alice, aliceSees],
          [bob, bobSees],
        ] as const) {
          const answer = await read(reader, "list", { of: "collections" }, list, used);
          assert.deepEqual(
            [answer.status, answer.calls.length],
            [status, status === 200 ? 1 : 0],
            `${library} ${collections}`
          );
        }
      }
    });

    it("lists collections by their folder, without a path", async () => {
      const alice = await owner();
      const collection = (path: string, more: object = {}) => ({
        collection_id: id,
        title: "Kites",
        manifest_path: path,
        lifecycle: "active",
        committed: 3,
        ...more,
      });
      const { body, calls } = await read(
        alice,
        "list",
        { of: "collections" },
        {
          collections: [
            collection("Knowledge Base/Records/Workshop/kites/_collection.md"),
            collection("Knowledge Base/Records/kites/_collection.md", { committed: null }),
            collection("Knowledge Base/Records/old/_collection.md", { lifecycle: "archived" }),
          ],
          truncated: { collections: false },
        }
      );
      assert.deepEqual(body.value, {
        partial: false,
        collections: [
          { id, title: "Kites", folder: "Workshop", count: 3 },
          { id, title: "Kites", folder: null, count: null },
        ],
      });
      assert.deepEqual(calls[0]!.arguments, {});
      const plans = await read(alice, "list", { of: "plans" }, { collections: [] });
      assert.equal(plans.calls[0]!.tool, "query_plan_items");
    });

    it("describes the fields, also one that is named like a part of every object", async () => {
      const alice = await owner();
      const { body } = await read(
        alice,
        "fields",
        { id },
        {
          contract: { title: "Kites", semantic_profile: "records" },
          natural_key: ["maker"],
          fields: { maker: { type: "string" }, constructor: { type: "string", unit: "" } },
          observed_values: { maker: { values: [{ value: "Ada" }], truncated: false } },
        }
      );
      const field = { type: "string", unit: null, description: null };
      assert.deepEqual(body.value, {
        title: "Kites",
        plan: false,
        key: ["maker"],
        fields: [
          { name: "maker", ...field, values: ["Ada"] },
          { name: "constructor", ...field, values: null },
        ],
      });
    });

    it("reads a plan with what was finished and put away", async () => {
      const alice = await owner();
      const { calls } = await read(
        alice,
        "rows",
        { of: "plans", id, limit: 200 },
        { rows: [], total_matched: 0 }
      );
      assert.equal(calls[0]!.tool, "query_plan_items");
      assert.deepEqual(calls[0]!.arguments, {
        collection: id,
        limit: 200,
        filters: [],
        sort_by: "title",
        options: { lifecycle: "all" },
      });
    });

    it("turns filters, days and sorting into the server's own words, and hides its columns", async () => {
      const alice = await owner();
      const { body, calls } = await read(
        alice,
        "rows",
        {
          of: "collections",
          id,
          filters: [
            { field: "maker", op: "icontains", value: "ada" },
            { field: "sold", op: "missing" },
            { field: "strength", op: "eq", value: "5 mg" },
            { field: "wind", op: "eq", value: 5 },
          ],
          days: { field: "flown_at", timed: true, from: "2026-02-03", to: "2026-02-04" },
          sort: { field: "maker", descending: true },
          limit: 25,
          continuation: "next",
        },
        {
          rows: [
            {
              id: "kite.1234",
              maker: "Ada Example",
              sizes: [1, 2],
              record_id: id,
              collection_id: id,
              item_version: "v",
              inferred: false,
              ambiguous: false,
            },
          ],
          total_matched: 41,
          continuation: "more",
        }
      );
      assert.deepEqual(calls[0]!.arguments, {
        collection: id,
        limit: 25,
        filters: [
          { column: "maker", op: "icontains", value: "ada" },
          { column: "sold", op: "missing" },
          // The server's plain "eq" takes "5 mg" and "5 ml" for one number.
          { column: "strength", op: "in", value: ["5 mg"] },
          { column: "wind", op: "eq", value: 5 },
          // The whole last day, and not only its first moment.
          { column: "flown_at", op: "lt", value: "2026-02-05" },
        ],
        sort_by: "maker",
        descending: true,
        more: "next",
        options: {
          date_column: "flown_at",
          date_from: "2026-02-03",
          detail: "full",
        },
      });
      assert.deepEqual(body.value, {
        total: 41,
        continuation: "more",
        rows: [
          {
            id,
            page: "kite.1234",
            values: { maker: "Ada Example", sizes: [1, 2] },
          },
        ],
        part: null,
      });
      // A table asks for its own columns, and a row that is too large comes in parts.
      const part = { start: 0, end: 19, total: 60_000, text: '{"row":{"note":"long' };
      const large = await read(
        alice,
        "rows",
        { of: "collections", id, columns: ["maker"], limit: 7 },
        { rows: [], total_matched: 1, continuation: "rest", fragment: { ...part, join: "how" } }
      );
      assert.deepEqual(large.calls[0]!.arguments, {
        collection: id,
        limit: 7,
        filters: [],
        columns: ["maker"],
        options: {},
      });
      assert.deepEqual(large.body.value, { rows: [], total: 1, continuation: "rest", part });
    });

    it("asks for groups by size or by month, and for the plain form where files hold the rows", async () => {
      const alice = await owner();
      const count = { op: "count" };
      const typed = async (body: object, reply: unknown = { groups: [], has_more: false }) => {
        const answer = await read(alice, "groups", { id, ...body }, reply);
        const options = answer.calls[0]?.arguments as { options: { query: object } } | undefined;
        return { ...answer, query: options?.options.query };
      };
      const ranked = await typed(
        { by: { field: "maker" }, measure: { op: "sum", field: "price" } },
        {
          groups: [
            { maker: "Ada", home_rows: 2, home_measured: 8.5 },
            // Without the field at all, as the server writes a row that does not have it.
            { home_rows: 1, home_measured: null },
          ],
          has_more: true,
          next_cursor: "on",
        }
      );
      assert.deepEqual(ranked.query, {
        version: 1,
        group_by: [{ field: "maker" }],
        aggregates: { home_rows: count, home_measured: { op: "sum", field: "price" } },
        order_by: [{ field: "home_measured", direction: "desc" }],
        page: { limit: 200 },
      });
      assert.deepEqual(ranked.body.value, {
        groups: [
          { value: "Ada", rows: 2, measured: 8.5 },
          { value: null, rows: 1, measured: null },
        ],
        continuation: "on",
        cut: false,
        undated: 0,
      });
      const days = { field: "flown_at", timed: true, from: "2026-01-01", to: "2026-03-31" };
      const combined = { count: 420, unresolved_rows: 0 };
      const monthly = await typed(
        {
          by: { field: "flown_at", bucket: "month" },
          measure: count,
          days,
          filters: [{ field: "maker", op: "eq", value: "Ada" }],
        },
        {
          groups: [{ flown_at: "2026-02-01", home_rows: 420, home_measured: 420, combined }],
          combined,
          has_more: true,
          next_cursor: "rows",
          flagged_rows: 3,
        }
      );
      // With a filter the cursor leads through the rows, and following it repeats the groups.
      assert.deepEqual(monthly.body.value, {
        groups: [{ value: "2026-02-01", rows: 420, measured: 420 }],
        continuation: null,
        cut: false,
        undated: 3,
      });
      assert.deepEqual(monthly.query, {
        version: 1,
        where: { all: [{ field: "maker", op: "eq", value: "Ada" }] },
        group_by: [{ field: "flown_at", bucket: "month", from: "2026-01-01", to: "2026-03-31" }],
        aggregates: { home_rows: count, home_measured: count },
        order_by: [{ field: "flown_at", direction: "asc" }],
        page: { limit: 1 },
      });
      // A group that Home cannot read is not left out without a word.
      const odd = [{ maker: ["Ada"], home_rows: 1, home_measured: 1 }];
      const part = await typed(
        { by: { field: "maker" }, measure: count },
        { groups: odd, has_more: false }
      );
      assert.equal((part.body.value as { cut: boolean }).cut, true);
      const long = { by: { field: "maker" }, measure: count, long: true };
      const { query } = (await typed(long)) as { query: { execution_profile?: string } };
      assert.equal(query.execution_profile, "analytics");
      assert.equal((await typed({ ...long, plain: true })).status, 400);
      const plain = await read(
        alice,
        "groups",
        { id, by: { field: "maker" }, measure: count, plain: true },
        { aggregate: { groups: [{ value: "Ada", count: 2 }], n: 21, truncated: true } }
      );
      assert.deepEqual((plain.calls[0]!.arguments as { options: object }).options, {
        aggregate: "group:maker",
      });
      assert.deepEqual(plain.body.value, {
        groups: [{ value: "Ada", rows: 2, measured: 2 }],
        continuation: null,
        cut: true,
        undated: 0,
      });
      // Whole days of a field with times have no typed form beside another group.
      const mixed = { by: { field: "maker" }, measure: count, days };
      const refused = await typed(mixed);
      assert.deepEqual([refused.status, refused.calls.length], [400, 0]);
      // A name with a dot leads the server to the collection behind a link.
      const sold = { filters: [{ field: "maker.town", op: "eq", value: "Hall" }] };
      for (const linked of [
        { by: { field: "maker.town" }, measure: count },
        { by: { field: "maker" }, measure: { op: "sum", field: "maker.age" } },
        { by: { field: "maker" }, measure: count, ...sold },
      ]) {
        const { status, calls } = await typed(linked);
        assert.deepEqual([status, calls.length], [400, 0]);
      }
    });

    it("gives one number with the rows that hold it", async () => {
      const alice = await owner();
      const { body, calls } = await read(
        alice,
        "number",
        { id, measure: { op: "avg", field: "price" } },
        { total_matched: 9, aggregate: { avg: 4.5, n: 6 } }
      );
      assert.deepEqual(body.value, { value: 4.5, held: 6, total: 9 });
      assert.deepEqual((calls[0]!.arguments as { options: object }).options, {
        aggregate: "avg:price",
      });
      const none = await read(
        alice,
        "number",
        { id, measure: { op: "count" } },
        { total_matched: 0, aggregate: {} }
      );
      assert.deepEqual(none.body.value, { value: null, held: 0, total: 0 });
    });

    it("passes on only the refusals that a page can act on", async () => {
      const alice = await owner();
      const rows = { of: "collections", id, limit: 25 };
      for (const [code, refused] of [
        ["QUERY_UNAVAILABLE", "plain_only"],
        ["QUERY_BUSY", "busy"],
        ["QUERY_FIELD_UNAVAILABLE", "plain_only"],
        ["QUERY_GROUP_LIMIT", "too_many"],
        ["QUERY_TIMEOUT", "too_long"],
        ["INVALID_RECORD_QUERY_FIELD", "no_field"],
        ["STALE_RECORD_SNAPSHOT", "changed"],
        ["STALE_PLAN_SNAPSHOT", "changed"],
        ["COLLECTION_NOT_FOUND", "absent"],
      ]) {
        const answer = await read(alice, "rows", rows, { error: { code, message: "private" } });
        assert.deepEqual(answer.body.value, { refused });
      }
      const other = await read(alice, "rows", rows, {
        error: { code: "BAD_COLUMN", message: "x" },
      });
      assert.equal(other.status, 503);
      assert.equal(JSON.stringify(other.body).includes("BAD_COLUMN"), false);
    });

    it("refuses what the browser may not choose, another account, and an account without the page", async () => {
      const alice = await owner();
      const bob = await owner();
      const rows = { of: "collections", id, limit: 25 };
      for (const [operation, body] of [
        ["rows", { ...rows, limit: 5000 }],
        ["rows", { ...rows, id: "../other" }],
        ["rows", { ...rows, options: { query: { sql: "SELECT 1" } } }],
        ["rows", { ...rows, filters: [{ field: "a", op: "regex", value: "x" }] }],
        [
          "rows",
          { ...rows, days: { field: "a", timed: false, from: "2026-02-02", to: "2026-02-01" } },
        ],
        ["number", { id, measure: { op: "sum" } }],
        [
          "groups",
          { id, by: { field: "a", bucket: "month" }, measure: { op: "count" }, plain: true },
        ],
        ["list", { of: "everything" }],
      ] as const) {
        const refused = await read(alice, operation, body);
        assert.deepEqual([refused.status, refused.calls.length], [400, 0], JSON.stringify(body));
      }
      const changed = await read(alice, "rows", { ...rows, tenantId: bob.tenantId });
      assert.deepEqual([changed.status, changed.calls.length], [403, 0]);
      const hidden = await read(alice, "rows", rows, {}, ENV);
      assert.deepEqual([hidden.status, hidden.calls.length], [404, 0]);
    });
  });

  describe("library", () => {
    const libraryEnv = { ...ENV, EXOMEM_CLOUD_LIBRARY_ENABLED: "true" };
    const read = async (
      reader: Owner,
      operation: "counts" | "topics" | "pages" | "page",
      body: Record<string, unknown>,
      reply: unknown,
      env: Record<string, string> = libraryEnv
    ) => {
      const cell = fakeCell(() => reply);
      const response = await handleCloudLibraryRequest(
        browserRequest(reader, "POST", `/api/exomem/cloud/library/${operation}`, body),
        operation,
        { fetchCell: cell.fetchCell, env }
      );
      return { status: response.status, body: await json(response), calls: cell.calls, response };
    };
    const noPages = { result: { hits: [] } };

    it("shows a read that the gateway refuses once as unavailable, and sends it once", async () => {
      const alice = await owner();
      const cell = fakeCell(() => noPages);
      let refused = 0;
      const answer = await handleCloudLibraryRequest(
        browserRequest(alice, "POST", "/api/exomem/cloud/library/pages", {
          view: { of: "newest" },
        }),
        "pages",
        {
          fetchCell: (async (...call: Parameters<typeof fetch>) => {
            if (refused) return cell.fetchCell(...call);
            refused += 1;
            return Response.json({ error: "RATE_LIMITED" }, { status: 429 });
          }) as typeof fetch,
          env: libraryEnv,
        }
      );
      assert.equal(answer.status, 503);
      assert.deepEqual(await json(answer), { tenantId: alice.tenantId, state: "unavailable" });
      assert.equal(refused, 1);
      assert.equal(cell.calls.length, 0);
    });

    it("reads the counts of the session's own memory, and no number the memory does not give", async () => {
      const alice = await owner();
      const reply = {
        subject: "note-types",
        counts: "available",
        entries: [
          {
            key: "insight",
            label: "Insight",
            count: 4,
            attributes: { role: "note", folder: "Insights", cue_nouns: ["x"] },
          },
          { key: "recipe", label: null, attributes: null },
        ],
        continuation: null,
      };
      const counts = await read(alice, "counts", { of: "note-types" }, reply);
      assert.equal(counts.status, 200);
      assert.match(counts.response.headers.get("cache-control")!, /no-store/);
      assert.deepEqual(counts.body, {
        tenantId: alice.tenantId,
        state: "live",
        value: {
          counted: true,
          complete: true,
          entries: [
            { key: "insight", label: "Insight", role: "note", folder: "Insights", count: 4 },
            { key: "recipe", label: null, role: null, folder: null, count: null },
          ],
        },
      });
      assert.equal(counts.calls[0]!.routedTenantId, alice.tenantId);
      assert.equal(counts.calls[0]!.tool, "inspect_memory");
      assert.deepEqual(counts.calls[0]!.arguments, {
        operation: "schema.inspect",
        arguments: { subject: "note-types", limit: 64 },
      });

      const uncounted = await read(
        alice,
        "counts",
        { of: "entity-types" },
        { ...reply, counts: "unavailable", continuation: "more" }
      );
      assert.deepEqual(uncounted.body.value, {
        counted: false,
        complete: false,
        entries: [
          { key: "insight", label: "Insight", role: "note", folder: "Insights", count: null },
          { key: "recipe", label: null, role: null, folder: null, count: null },
        ],
      });
    });

    it("reads topics and projects from the memory's own map", async () => {
      const alice = await owner();
      const anchor = { kind: "anchor", title: "Example", path: "Private/path.md" };
      const topics = await read(
        alice,
        "topics",
        { continuation: "previous" },
        {
          ref: "evermatter://map",
          state: "ready",
          items: [
            { ...anchor, ref: "project:example-one", anchor_kind: "project", description: "Why." },
            { ...anchor, ref: "evermatter://memory/example", anchor_kind: "entity" },
            { kind: "topic", title: "Gardening", ref: "evermatter://map/topic/gardening" },
            { kind: "topic", title: "Unusable", ref: "evermatter://map/topic/a b" },
          ],
          continuation: "more",
          store: { name: "Example" },
        }
      );
      assert.deepEqual(topics.body.value, {
        ready: true,
        continuation: "more",
        topics: [{ key: "gardening", title: "Gardening", description: null }],
        projects: [{ key: "example-one", title: "Example", description: "Why." }],
      });
      assert.equal(topics.calls[0]!.tool, "read_page");
      assert.deepEqual(topics.calls[0]!.arguments, { page: "evermatter://map", more: "previous" });
    });

    it("turns each view into the server's own filter", async () => {
      const alice = await owner();
      const tag = "page.tags";
      const cases = [
        [{ of: "everything" }, {}, "full"],
        [{ of: "newest" }, { filters: { $not: { "page.type": { $eq: "source" } } } }, "full"],
        [{ of: "type", type: "research-note" }, { types: ["research-note"] }, "compact"],
        [{ of: "entities" }, { types: ["entity"] }, "full"],
        [{ of: "entities", kind: "person" }, { types: ["entity"] }, "full", 100],
        [{ of: "files", file: "pdf" }, { types: ["source"], file_types: ["pdf"] }, "full"],
        [
          { of: "sources" },
          { types: ["source"], filters: { $not: { [tag]: { $contains: "evidence" } } } },
          "full",
        ],
        [
          { of: "evidence", file: "image" },
          { types: ["source"], tags: ["evidence"], file_types: ["image"] },
          "full",
        ],
        [{ of: "project", key: "example" }, { projects: ["example"] }, "full"],
      ] as const;
      for (const [view, filter, detail, limit = 25] of cases) {
        const pages = await read(alice, "pages", { view }, noPages);
        assert.equal(pages.status, 200);
        assert.equal(pages.calls[0]!.tool, "search_memory");
        assert.deepEqual(pages.calls[0]!.arguments, {
          query: "",
          ...filter,
          limit,
          detail,
          deep: false,
          options: { graph_enrich: false },
        });
      }
    });

    // A served memory answers only the fields that it indexes. Another one it refuses, or reads every
    // page for, which a large memory does not do in time.
    it("asks for no field that the memory has to open every page for", async () => {
      const alice = await owner();
      for (const view of [
        { of: "everything" },
        { of: "newest" },
        { of: "type", type: "insight" },
        { of: "entities" },
        { of: "entities", kind: "person" },
        { of: "files", file: "pdf" },
        { of: "sources", file: "pdf" },
        { of: "evidence", file: "pdf" },
        { of: "project", key: "example" },
      ]) {
        const { calls } = await read(alice, "pages", { view, until: "2026-10-12" }, noPages);
        const named = JSON.stringify(calls[0]!.arguments).match(/page\.[^"]+/g);
        for (const field of named ?? [])
          assert.ok(["page.type", "page.tags", "page.updated"].includes(field), field);
      }
    });

    it("lists a topic from the memory's own view of it", async () => {
      const alice = await owner();
      const view = { of: "topic", key: "gardening" };
      const { body, calls } = await read(
        alice,
        "pages",
        { view, continuation: "previous" },
        {
          ref: "evermatter://map/topic/gardening",
          state: "ready",
          stale: true,
          items: [
            {
              kind: "note",
              title: "Example",
              description: "A line.",
              ref: "evermatter://memory/example",
              activity: "2026-10-15",
              path: "Private/path.md",
            },
          ],
          continuation: "next",
        }
      );
      assert.equal(calls[0]!.tool, "read_page");
      assert.deepEqual(calls[0]!.arguments, {
        page: "evermatter://map/topic/gardening",
        more: "previous",
      });
      assert.deepEqual(body.value, {
        hits: [
          {
            ref: "evermatter://memory/example",
            title: "Example",
            type: "note",
            updated: "2026-10-15",
            media: null,
            folder: null,
            excerpt: "A line.",
          },
        ],
        continuation: "next",
        partial: false,
        behind: true,
        cutOff: false,
      });
      const refused = (code: string) => ({ error: { code } });
      const none = await read(alice, "pages", { view }, refused("NOT_FOUND"));
      assert.deepEqual([none.status, (none.body.value as { hits: unknown }).hits], [200, []]);
      assert.equal((await read(alice, "pages", { view }, refused("BUSY"))).status, 503);
      const nested = { result: refused("UNSUPPORTED_FILTER_FIELD") };
      const everything = { view: { of: "everything" } };
      assert.equal((await read(alice, "pages", everything, nested)).status, 503);
      const people = { view: { of: "entities", kind: "person" } };
      assert.equal((await read(alice, "pages", people, refused("NOT_FOUND"))).status, 503);
      assert.equal((await read(alice, "pages", { view, query: "x" }, noPages)).status, 400);
    });

    it("opens one page with what it is, and no vault path", async () => {
      const alice = await owner();
      const body = { ref: "abcdefg.hjkm" };
      const page = await read(alice, "page", body, {
        path: "Private/path.md",
        title: "Ada Example",
        body: "# Ada Example",
        frontmatter: { type: "entity", entity_type: "person", updated: "2026-10-15", tags: ["x"] },
      });
      assert.deepEqual(page.body.value, {
        title: "Ada Example",
        summary: null,
        notes: null,
        notesCut: false,
        body: "# Ada Example",
        leftOut: null,
        type: "entity",
        kind: "person",
        updated: "2026-10-15",
      });
      assert.equal(page.calls[0]!.tool, "read_page");
      assert.deepEqual(page.calls[0]!.arguments, {
        page: "abcdefg.hjkm",
        part: "text",
        options: { include_raw: false },
      });
    });

    it("pages through a kind and finds inside it, with only the fields Library shows", async () => {
      const alice = await owner();
      const pages = await read(
        alice,
        "pages",
        { view: { of: "type", type: "insight" }, query: "lantern", continuation: "previous-page" },
        {
          result: {
            hits: [
              {
                id: "abcdefg.hjkm",
                type: "insight",
                title: "Example",
                updated: "2026-10-15",
                excerpt: "A line.",
                media_type: "pdf",
                path: "Private/Entities/People/ada.md",
                score: 1,
              },
            ],
            continuation: "next-page",
          },
        }
      );
      assert.deepEqual(pages.body.value, {
        hits: [
          {
            ref: "abcdefg.hjkm",
            title: "Example",
            type: "insight",
            updated: "2026-10-15",
            media: "pdf",
            folder: "People",
            excerpt: "A line.",
          },
        ],
        continuation: "next-page",
        partial: false,
        cutOff: false,
      });
      assert.equal(pages.calls[0]!.arguments.query, "lantern");
      assert.equal(pages.calls[0]!.arguments.more, "previous-page");
    });

    it("carries a list on from a day, beside the view's own filter", async () => {
      const alice = await owner();
      const day = { "page.updated": { $lte: "2026-10-12" } };
      const notEvidence = { $not: { "page.tags": { $contains: "evidence" } } };
      for (const [view, filters] of [
        [{ of: "type", type: "insight" }, day],
        [{ of: "entities", kind: "person" }, day],
        [{ of: "sources" }, { $and: [notEvidence, day] }],
      ]) {
        const { calls } = await read(alice, "pages", { view, until: "2026-10-12" }, noPages);
        assert.deepEqual((calls[0]!.arguments as { filters: unknown }).filters, filters);
      }
    });

    it("does not take a full answer that says nothing about more for the end of a list", async () => {
      const alice = await owner();
      const hits = Array.from({ length: 25 }, (_, number) => ({ id: `page${number}.abcd` }));
      const body = { view: { of: "everything" } };
      for (const [result, cutOff] of [
        [{ hits }, true],
        [{ hits, more_may_match: false }, false],
        [{ hits: hits.slice(1) }, false],
        [{ hits, more_may_match: true, continuation: "next" }, false],
      ] as const) {
        const pages = await read(alice, "pages", body, { result });
        assert.equal((pages.body.value as { cutOff: boolean }).cutOff, cutOff);
      }
    });

    it("can be on for one account alone", async () => {
      const alice = await owner();
      const bob = await owner();
      const env = { ...ENV, EXOMEM_CLOUD_LIBRARY_ENABLED: `${alice.tenantId}, another` };
      const body = { view: { of: "everything" } };
      assert.equal((await read(alice, "pages", body, noPages, env)).status, 200);
      const hidden = await read(bob, "pages", body, noPages, env);
      assert.deepEqual([hidden.status, hidden.calls.length], [404, 0]);
      const off = { ...ENV, EXOMEM_CLOUD_LIBRARY_ENABLED: "false" };
      assert.equal(cloudLibraryReleased(off), false);
      assert.equal((await read(alice, "pages", body, noPages, off)).status, 404);
    });

    it("refuses an undeclared field, another account, a foreign origin and a missing CSRF proof without a call", async () => {
      const alice = await owner();
      const bob = await owner();
      const everything = { view: { of: "everything" } };
      for (const [operation, body, status] of [
        ["counts", { of: "vaults" }, 400],
        ["counts", { of: "relations", limit: 5000 }, 400],
        ["topics", { page: "evermatter://memory/example" }, 400],
        // A brief is no page, and a read of one can write.
        ["page", { ref: "evermatter://brief/example" }, 400],
        ["page", { ref: "skill://example" }, 400],
        ["page", { ref: " skill://example" }, 400],
        ["page", { ref: "\u001fskill://example" }, 400],
        ["page", { ref: "example.page\n" }, 400],
        ["pages", { ...everything, until: "yesterday" }, 400],
        ["pages", { ...everything, query: "example", until: "2026-10-12" }, 400],
        ["pages", { ...everything, tool: "create_note" }, 400],
        ["pages", { view: { of: "type", type: "../secret" } }, 400],
        ["pages", { view: { of: "type", type: "insight", tags: ["x"] } }, 400],
        ["pages", { view: { of: "sources", file: "exe" } }, 400],
        ["pages", { ...everything, tenantId: bob.tenantId }, 403],
      ] as const) {
        const refused = await read(alice, operation, body, noPages);
        assert.equal(refused.status, status, `${operation} ${JSON.stringify(Object.keys(body))}`);
        assert.equal(refused.calls.length, 0);
      }
      for (const kind of ["origin", "csrf"] as const) {
        const cell = fakeCell(() => noPages);
        const request = browserRequest(
          alice,
          "POST",
          "/api/exomem/cloud/library/pages",
          everything
        );
        if (kind === "origin") request.headers.set("origin", "https://foreign.example.test");
        else request.headers.delete("x-exomem-csrf");
        const response = await handleCloudLibraryRequest(request, "pages", {
          fetchCell: cell.fetchCell,
          env: libraryEnv,
        });
        assert.equal(response.status, 403);
        assert.equal(cell.calls.length, 0);
      }
    });

    it("stays hidden while its switch is off, also when the viewer is on", async () => {
      const alice = await owner();
      const env = { ...ENV, EXOMEM_CLOUD_VIEWER_ENABLED: "true" };
      const hidden = await read(alice, "topics", {}, {}, env);
      assert.equal(hidden.status, 404);
      assert.equal(hidden.calls.length, 0);
    });

    it("logs the read, its outcome and its duration, never what was asked or found", async () => {
      const alice = await owner();
      const lines: unknown[] = [];
      const info = mock.method(console, "info", (line: unknown) => void lines.push(line));
      const warn = mock.method(console, "warn", (line: unknown) => void lines.push(line));
      try {
        const body = { view: { of: "everything" }, query: "private phrase" };
        const hit = { id: "abcdefg.hjkm", title: "Private title" };
        assert.equal((await read(alice, "pages", body, { result: { hits: [hit] } })).status, 200);
        assert.equal(
          (await read(alice, "pages", body, { result: { hits: ["Private", 1, 2] } })).status,
          503
        );
      } finally {
        info.mock.restore();
        warn.mock.restore();
      }
      const reads = lines.filter(
        (line) => (line as { event?: string }).event === "exomem_cloud_read"
      ) as { ms: number }[];
      assert.deepEqual(
        reads.map(({ ms, ...line }) => ({ ...line, timed: Number.isInteger(ms) && ms >= 0 })),
        ["live", "answer_shape"].map((outcome) => ({
          event: "exomem_cloud_read",
          surface: "library",
          operation: "pages",
          outcome,
          timed: true,
        }))
      );
      assert.deepEqual(
        lines.filter((line) => !reads.includes(line as (typeof reads)[number])),
        [{ event: "exomem_cloud_viewer_answer_shape", operation: "pages", fields: ["result.hits"] }]
      );
      const logged = JSON.stringify(lines);
      for (const secret of ["rivate", "abcdefg", alice.tenantId, alice.userId])
        assert.ok(!logged.includes(secret));
    });
  });

  describe("exports", () => {
    it("binds an encrypted CLI request to its recipient and waits for independent evidence", async () => {
      const alice = await owner({ desired: "stopped" });
      const token = await mintCliToken(alice);
      const { privateKey } = generateKeyPairSync("ed25519");
      const env = {
        ...ENV,
        EXOMEM_CLOUD_GRANT_SIGNING_KEY: privateKey
          .export({ format: "pem", type: "pkcs8" })
          .toString(),
      };
      const exportId = randomUUID();
      const recipient = await identityToRecipient(await generateIdentity());
      const payload = { format: "age-v1", export_id: exportId, recipient };
      const start = (body: unknown) =>
        handleCloudExportsRequest(bearerRequest(token, "POST", "/api/exomem/cloud/exports", body), {
          env,
        });

      assert.equal((await start(payload)).status, 409);
      const oldExport = randomUUID();
      assert.equal((await start({ export_id: oldExport })).status, 201);
      await pool.query(
        "UPDATE exomem_cloud_cells SET encrypted_exports_enrolled_at = now() WHERE cell_id = $1",
        [alice.cellId]
      );
      const draining = await handleCloudExportsRequest(
        bearerRequest(token, "GET", "/api/exomem/cloud/exports"),
        { env }
      );
      assert.equal(cloudExportReply.parse(await draining.json()).export.state, "packing");
      assert.equal((await start(payload)).status, 409);
      await markReady(oldExport);
      const empty = await handleCloudExportsRequest(
        bearerRequest(token, "GET", "/api/exomem/cloud/exports"),
        { env }
      );
      const offered = cloudExportReply.parse(await empty.json()).export;
      assert.equal(offered.state, "none");
      assert.equal(offered.new_export_format, "age-v1");
      assert.equal(offered.format, undefined);
      assert.equal((await start({ export_id: oldExport })).status, 409);
      assert.equal((await start({ export_id: exportId })).status, 409);
      const unsigned = await handleCloudExportsRequest(
        bearerRequest(token, "POST", "/api/exomem/cloud/exports", payload),
        { env: { ...env, EXOMEM_CLOUD_GRANT_SIGNING_KEY: "" } }
      );
      assert.equal(unsigned.status, 503);
      assert.equal(
        ((await json(unsigned)).error as { code: string }).code,
        "EXPORT_SIGNING_UNAVAILABLE"
      );
      assert.equal((await start(payload)).status, 201);
      assert.equal((await start(payload)).status, 200);
      assert.equal(
        (
          await start({
            ...payload,
            recipient: await identityToRecipient(await generateIdentity()),
          })
        ).status,
        409
      );

      const { rows } = await pool.query(
        "SELECT recipient, operation_grant FROM exomem_cloud_exports WHERE export_id = $1",
        [exportId]
      );
      assert.equal(rows[0].recipient, recipient);
      const claims = JSON.parse(
        Buffer.from(rows[0].operation_grant.split(".")[1], "base64url").toString()
      );
      assert.equal(claims.recipient, recipient);
      assert.equal(claims.object_key, `exports/${alice.cellId}/${exportId}.age`);

      await markReady(exportId);
      const view = await handleCloudExportsRequest(
        bearerRequest(token, "GET", "/api/exomem/cloud/exports"),
        { env }
      );
      const packing = cloudExportReply.parse(await view.json()).export;
      assert.equal(packing.state, "packing");
      assert.equal(packing.format, "age-v1");
      const path = `/api/exomem/cloud/exports/${exportId}/link`;
      const legacy = await handleCloudExportLinkRequest(
        bearerRequest(token, "POST", path),
        exportId,
        { env }
      );
      const protectedLink = await handleCloudExportLinkRequest(
        bearerRequest(token, "POST", path, { format: "age-v1" }),
        exportId,
        { env }
      );
      assert.equal(legacy.status, 409);
      assert.equal(protectedLink.status, 409);
      assert.equal(
        (
          await pool.query(
            "SELECT link_requested_at FROM exomem_cloud_exports WHERE export_id = $1",
            [exportId]
          )
        ).rows[0].link_requested_at,
        null
      );
    });

    it("supersedes only the confirmed protected predecessor while it is still packing", async () => {
      const alice = await owner();
      const { privateKey } = generateKeyPairSync("ed25519");
      const env = {
        ...ENV,
        EXOMEM_CLOUD_GRANT_SIGNING_KEY: privateKey
          .export({ format: "pem", type: "pkcs8" })
          .toString(),
      };
      await pool.query(
        "UPDATE exomem_cloud_cells SET encrypted_exports_enrolled_at = now() WHERE cell_id = $1",
        [alice.cellId]
      );
      const start = (body: unknown) =>
        handleCloudExportsRequest(
          browserRequest(alice, "POST", "/api/exomem/cloud/exports", body),
          { env }
        );
      const first = {
        format: "age-v1",
        export_id: randomUUID(),
        recipient: await identityToRecipient(await generateIdentity()),
      };
      const next = {
        format: "age-v1",
        export_id: randomUUID(),
        recipient: await identityToRecipient(await generateIdentity()),
      };

      assert.equal((await start(first)).status, 201);
      assert.equal((await start(next)).status, 409);
      assert.equal((await start({ ...next, supersedes_export_id: randomUUID() })).status, 409);
      assert.equal((await start({ ...next, supersedes_export_id: first.export_id })).status, 201);
      const { rows } = await pool.query(
        "SELECT export_id, requested_state FROM exomem_cloud_exports WHERE cell_id = $1",
        [alice.cellId]
      );
      assert.deepEqual(
        new Map(rows.map((row) => [row.export_id, row.requested_state])),
        new Map([
          [first.export_id, "superseded"],
          [next.export_id, "requested"],
        ])
      );
    });

    it("names the open protected request a new export supersedes", async () => {
      const alice = await owner();
      const { privateKey } = generateKeyPairSync("ed25519");
      const env = {
        ...ENV,
        EXOMEM_CLOUD_GRANT_SIGNING_KEY: privateKey
          .export({ format: "pem", type: "pkcs8" })
          .toString(),
      };
      await pool.query(
        "UPDATE exomem_cloud_cells SET encrypted_exports_enrolled_at = now() WHERE cell_id = $1",
        [alice.cellId]
      );
      const start = (body: unknown) =>
        handleCloudExportsRequest(
          browserRequest(alice, "POST", "/api/exomem/cloud/exports", body),
          { env }
        );
      const first = {
        format: "age-v1",
        export_id: randomUUID(),
        recipient: await identityToRecipient(await generateIdentity()),
      };
      const next = {
        format: "age-v1",
        export_id: randomUUID(),
        recipient: await identityToRecipient(await generateIdentity()),
      };

      assert.equal((await start(first)).status, 201);
      assert.equal((await showExport(alice)).new_export_supersedes, first.export_id);

      await pool.query(
        "UPDATE exomem_cloud_exports SET observed_state = 'failed', error_code = 'EXPORT_FAILED' WHERE export_id = $1",
        [first.export_id]
      );
      assert.equal((await showExport(alice)).new_export_supersedes, first.export_id);
      await pool.query(
        "UPDATE exomem_cloud_exports SET observed_state = 'expired', expires_at = now() WHERE export_id = $1",
        [first.export_id]
      );
      assert.equal((await showExport(alice)).new_export_supersedes, first.export_id);

      const created = await start({ ...next, supersedes_export_id: first.export_id });
      assert.equal(created.status, 201);
      const answer = cloudExportReply.parse(await created.json()).export;
      assert.equal(answer.export_id, next.export_id);
      assert.equal(answer.new_export_supersedes, next.export_id);
      const shown = await showExport(alice);
      assert.equal(shown.export_id, next.export_id);
      assert.equal(shown.new_export_supersedes, next.export_id);
      assert.notEqual(shown.new_export_supersedes, first.export_id);

      const legacyOwner = await owner();
      const legacyId = randomUUID();
      assert.equal((await startExport(legacyOwner, { export_id: legacyId })).status, 201);
      assert.equal((await showExport(legacyOwner)).new_export_supersedes, undefined);
    });

    // R2-1: after publication only the export request and the attempt decide what the owner sees. Without
    // this, a controller that can write any observation could take away an export the executor verified.
    it("keeps a published encrypted export ready, with its link, whatever the controller writes afterwards", async () => {
      const alice = await owner();
      const exportId = await startProtectedExport(alice);
      assert.equal((await showExport(alice)).state, "packing");
      assert.equal((await requestProtectedLink(alice, exportId)).status, 409);

      await publishProtectedExport(alice, exportId);
      const attempt = (
        await pool.query(
          "SELECT verified_at, link_expires_at, version_id FROM exomem_cloud_export_attempts WHERE export_id = $1",
          [exportId]
        )
      ).rows[0];
      const writes = [
        "observed_state = 'failed', error_code = 'EXPORT_FAILED'",
        "observed_state = 'expired', error_code = NULL, expires_at = now() - interval '1 day'",
        `observed_state = 'ready', archive_bytes = 1, archive_sha256 = '${"b".repeat(64)}',
         ready_at = now() - interval '2 days', expires_at = now() - interval '1 day'`,
      ];
      for (const write of [null, ...writes]) {
        if (write)
          await pool.query(`UPDATE exomem_cloud_exports SET ${write} WHERE export_id = $1`, [
            exportId,
          ]);
        const shown = await showExport(alice);
        assert.equal(shown.state, "ready", write ?? "published");
        assert.equal(shown.ready_at, attempt.verified_at.toISOString());
        assert.equal(shown.expires_at, attempt.link_expires_at.toISOString());
        assert.equal(shown.archive_bytes, 12582912);
        assert.equal(shown.archive_sha256, "c".repeat(64));
        assert.equal(shown.format, "age-v1");
        const issued = await requestProtectedLink(alice, exportId);
        assert.equal(issued.status, 200, write ?? "published");
        const link = cloudProtectedExportLink.parse(await issued.json());
        assert.equal(link.export_id, exportId);
        assert.equal(link.version_id, attempt.version_id);
        assert.deepEqual(new URL(link.url).searchParams.getAll("versionId"), [attempt.version_id]);
        assert.equal(link.ciphertext_bytes, 12582912);
        assert.equal(link.ciphertext_sha256, "c".repeat(64));
      }

      // Another tenant's session finds nothing, and a legacy link request on this export stays refused.
      const bob = await owner();
      assert.equal((await requestProtectedLink(bob, exportId)).status, 404);
      assert.equal((await requestLink(alice, exportId)).status, 409);

      // A newer export replacing it is the one thing the request side can still end.
      await pool.query(
        "UPDATE exomem_cloud_exports SET requested_state = 'superseded' WHERE export_id = $1",
        [exportId]
      );
      const replaced = await showExport(alice);
      assert.equal(replaced.state, "expired");
      assert.equal(replaced.expires_at, null);
      const gone = await requestProtectedLink(alice, exportId);
      assert.equal(gone.status, 410);
      assert.equal(((await json(gone)).error as { code: string }).code, "EXPORT_EXPIRED");
    });

    it("expires a published encrypted export when the executor ends its attempt or its link runs out", async () => {
      const ended = await owner();
      const endedId = await startProtectedExport(ended);
      await publishProtectedExport(ended, endedId);
      await pool.query(
        "UPDATE exomem_cloud_export_attempts SET ended_at = now() WHERE export_id = $1",
        [endedId]
      );
      assert.equal((await showExport(ended)).state, "expired");
      assert.equal((await requestProtectedLink(ended, endedId)).status, 410);

      const lapsing = await owner();
      const lapsingId = await startProtectedExport(lapsing);
      await publishProtectedExport(lapsing, lapsingId);
      assert.equal((await showExport(lapsing)).state, "ready");
      const later = await readCloudExport(
        { userId: lapsing.userId, tenantId: lapsing.tenantId },
        new Date(Date.now() + 25 * 60 * 60 * 1000)
      );
      assert.equal(later.state, "expired");
    });

    // An attempt the executor ended before it published has no version coming, so the controller's
    // "still packing" must not hold the owner waiting. A controller failure shows its code only when it
    // is one: free text in that field never reaches the owner.
    it("shows an unpublished encrypted export as failed once its attempt ended, and a controller failure only with a well-formed code", async () => {
      const ended = await owner();
      const endedId = await startProtectedExport(ended);
      await pool.query(
        `INSERT INTO exomem_cloud_export_attempts
           (export_id, cell_id, source_binding_id, authority_until, pause_pod_uid, ended_at)
         VALUES ($1, $2, $3, now() + interval '1 hour', $4, now())`,
        [endedId, ended.cellId, await recordSourceBinding(ended), randomUUID()]
      );
      for (const controller of [
        "observed_state = 'ready', ready_at = now(), expires_at = now() + interval '1 day', archive_bytes = 1, archive_sha256 = '" +
          "b".repeat(64) +
          "'",
        "observed_state = 'expired', expires_at = now() - interval '1 day'",
      ]) {
        await pool.query(`UPDATE exomem_cloud_exports SET ${controller} WHERE export_id = $1`, [
          endedId,
        ]);
        const shown = await showExport(ended);
        assert.equal(shown.state, "failed", controller);
        assert.equal(shown.error_code, "EXPORT_ATTEMPT_ENDED");
      }
      assert.equal((await requestProtectedLink(ended, endedId)).status, 409);

      const failing = await owner();
      const failingId = await startProtectedExport(failing);
      for (const [written, shown] of [
        ["PACK_FAILED", "PACK_FAILED"],
        ["pod/export-1 exited 137: out of memory", "EXPORT_FAILED"],
      ]) {
        await pool.query(
          "UPDATE exomem_cloud_exports SET observed_state = 'failed', error_code = $2 WHERE export_id = $1",
          [failingId, written]
        );
        const view = await showExport(failing);
        assert.equal(view.state, "failed");
        assert.equal(view.error_code, shown);
      }
    });

    // The link is served as the executor stored it. A stored URL that pins another version than the one
    // the attempt verified must never reach the owner, whatever wrote it.
    it("refuses a stored link that does not pin the published version", async () => {
      const alice = await owner();
      const exportId = await startProtectedExport(alice);
      await publishProtectedExport(
        alice,
        exportId,
        "https://objects.example.test/exports/object.age?versionId=version-2"
      );
      const refused = await requestProtectedLink(alice, exportId);
      assert.equal(refused.status, 502);
      assert.equal(((await json(refused)).error as { code: string }).code, "EXPORT_LINK_INVALID");
    });

    it("refuses a published protected link on another host, or every one with the staging endpoint unset", async () => {
      const elsewhere = await owner();
      const elsewhereId = await startProtectedExport(elsewhere);
      await publishProtectedExport(
        elsewhere,
        elsewhereId,
        "https://elsewhere.example.test/exports/object.age?versionId=version-1"
      );
      const foreign = await requestProtectedLink(elsewhere, elsewhereId);
      assert.equal(foreign.status, 502);
      assert.equal(((await json(foreign)).error as { code: string }).code, "EXPORT_LINK_INVALID");

      const unset = await owner();
      const unsetId = await startProtectedExport(unset);
      await publishProtectedExport(unset, unsetId);
      const withoutEndpoint: Record<string, string> = { ...ENV };
      delete withoutEndpoint.EXOMEM_CLOUD_EXPORT_STAGING_ENDPOINT;
      const refused = await requestProtectedLink(unset, unsetId, withoutEndpoint);
      assert.equal(refused.status, 502);
      assert.equal(((await json(refused)).error as { code: string }).code, "EXPORT_LINK_INVALID");
    });

    it("hides one tenant's export and its link from another tenant", async () => {
      const alice = await owner();
      const bob = await owner();
      const started = await json(await startExport(alice));
      const exportId = (started.export as { export_id: string }).export_id;
      await markReady(exportId);

      assert.equal((await requestLink(bob, exportId)).status, 404);
      const bobsView = await handleCloudExportsRequest(
        browserRequest(bob, "GET", "/api/exomem/cloud/exports"),
        { env: ENV }
      );
      assert.equal(((await json(bobsView)).export as { state: string }).state, "none");
      const untouched = await pool.query(
        "SELECT link_requested_at FROM exomem_cloud_exports WHERE export_id = $1",
        [exportId]
      );
      assert.equal(untouched.rows[0].link_requested_at, null);
    });

    it("answers a retry of the same export id with that export, and refuses a second one while packing", async () => {
      const alice = await owner();
      const exportId = randomUUID();
      const first = await startExport(alice, { export_id: exportId });
      assert.equal(first.status, 201);
      const retry = await startExport(alice, { export_id: exportId });
      assert.equal(retry.status, 200);
      assert.equal(((await json(retry)).export as { export_id: string }).export_id, exportId);
      const second = await startExport(alice);
      assert.equal(second.status, 409);
      assert.equal(((await json(second)).error as { code: string }).code, "EXPORT_IN_PROGRESS");
    });

    it("supersedes a ready export only together with starting the next one", async () => {
      const alice = await owner();
      const bob = await owner();
      const ready = (await json(await startExport(alice))).export as { export_id: string };
      await markReady(ready.export_id);
      const bobs = (await json(await startExport(bob))).export as { export_id: string };

      // The insert fails on an id another tenant holds: the supersede must roll back with it.
      const clash = await startExport(alice, { export_id: bobs.export_id });
      assert.equal(clash.status, 409);
      const kept = await pool.query(
        "SELECT requested_state FROM exomem_cloud_exports WHERE export_id = $1",
        [ready.export_id]
      );
      assert.equal(kept.rows[0].requested_state, "requested");

      const next = await startExport(alice);
      assert.equal(next.status, 201);
      assert.equal(((await json(next)).export as { state: string }).state, "packing");
      const replaced = await pool.query(
        "SELECT requested_state FROM exomem_cloud_exports WHERE export_id = $1",
        [ready.export_id]
      );
      assert.equal(replaced.rows[0].requested_state, "superseded");
      assert.equal((await requestLink(alice, ready.export_id)).status, 410);
    });

    it("refuses a cell that never ran, and lets a stopped cell that ran export without a pause", async () => {
      const neverRan = await owner({ desired: "stopped", image: null });
      const refused = await startExport(neverRan);
      assert.equal(refused.status, 409);
      assert.equal(((await json(refused)).error as { code: string }).code, "EXPORT_NO_DATA");

      const suspended = await owner({ desired: "stopped" });
      const started = await startExport(suspended);
      assert.equal(started.status, 201);
      assert.equal(
        ((await json(started)).export as { pauses_assistants: boolean }).pauses_assistants,
        false
      );
      const running = await owner();
      const runningExport = (await json(await startExport(running))).export as {
        pauses_assistants: boolean;
      };
      assert.equal(runningExport.pauses_assistants, true);
    });

    it("refuses an export once the cell's deletion has begun", async () => {
      const alice = await owner();
      await pool.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
        [alice.cellId]
      );
      const refused = await startExport(alice);
      assert.equal(refused.status, 403);
      assert.equal(((await json(refused)).error as { code: string }).code, "EXPORT_UNAVAILABLE");
    });

    it("refuses a fourth export within 24 hours", async () => {
      const alice = await owner();
      for (let index = 0; index < 3; index += 1) {
        const started = await startExport(alice);
        assert.equal(started.status, 201);
        const id = ((await json(started)).export as { export_id: string }).export_id;
        await pool.query(
          "UPDATE exomem_cloud_exports SET observed_state = 'failed', error_code = 'EXPORT_FAILED' WHERE export_id = $1",
          [id]
        );
      }
      const fourth = await startExport(alice);
      assert.equal(fourth.status, 429);
      assert.ok(((await json(fourth)).error as { retryAfterMs?: number }).retryAfterMs! > 0);
    });

    it("waits for the controller's link: pending when it is late, then only a link issued for this request", async () => {
      const alice = await owner();
      const id = ((await json(await startExport(alice))).export as { export_id: string }).export_id;
      await markReady(id);
      // A link the controller issued for an earlier request is never handed out again.
      await pool.query(
        `UPDATE exomem_cloud_exports
         SET download_url = 'https://objects.example.test/old', download_url_expires_at = now() + interval '5 minutes',
             link_issued_at = now() - interval '1 minute', link_requested_at = now() - interval '2 minutes'
         WHERE export_id = $1`,
        [id]
      );

      const pending = await requestLink(alice, id);
      assert.equal(pending.status, 202);
      assert.deepEqual(await json(pending), { state: "pending" });
      assert.equal(pending.headers.get("cache-control"), "private, no-store, max-age=0");
      assert.equal(pending.headers.get("referrer-policy"), "no-referrer");

      // The controller answers the next request while it waits, as cellctl writes it.
      const firstRequest = await pool.query(
        "SELECT link_requested_at::text AS requested FROM exomem_cloud_exports WHERE export_id = $1",
        [id]
      );
      const answering = (async () => {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const { rowCount } = await pool.query(
            `UPDATE exomem_cloud_exports
             SET download_url = 'https://objects.example.test/fresh',
                 download_url_expires_at = now() + interval '5 minutes',
                 link_issued_at = GREATEST(clock_timestamp(), COALESCE(link_requested_at, '-infinity'))
             WHERE export_id = $1 AND link_requested_at > $2::timestamptz`,
            [id, firstRequest.rows[0].requested]
          );
          if (rowCount) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })();
      const issued = await requestLink(alice, id, 4_000);
      await answering;
      assert.equal(issued.status, 200);
      const link = await json(issued);
      assert.equal(link.url, "https://objects.example.test/fresh");
      assert.ok(Date.parse(link.url_expires_at as string) > Date.now());
      assert.equal(issued.headers.get("referrer-policy"), "no-referrer");
    });

    it("never hands out the link of an export that failed while the request waited", async () => {
      const alice = await owner();
      const id = ((await json(await startExport(alice))).export as { export_id: string }).export_id;
      await markReady(id);
      // cellctl reports a failure and still leaves a link and its issue time.
      const failing = (async () => {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const { rowCount } = await pool.query(
            `UPDATE exomem_cloud_exports
             SET observed_state = 'failed', error_code = 'EXPORT_FAILED',
                 download_url = 'https://objects.example.test/failed-export',
                 download_url_expires_at = now() + interval '5 minutes',
                 link_issued_at = GREATEST(clock_timestamp(), link_requested_at)
             WHERE export_id = $1 AND link_requested_at IS NOT NULL`,
            [id]
          );
          if (rowCount) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })();
      const refused = await requestLink(alice, id, 4_000);
      await failing;
      assert.equal(refused.status, 409);
      assert.equal(((await json(refused)).error as { code: string }).code, "EXPORT_NOT_READY");
    });

    for (const [problem, url, lifetime] of [
      ["is not https", "http://objects.example.test/archive", "5 minutes"],
      ["lasts longer than five minutes", "https://objects.example.test/archive", "1 day"],
    ] as const) {
      it(`refuses a controller link that ${problem}, and never shows it`, async () => {
        const alice = await owner();
        const id = ((await json(await startExport(alice))).export as { export_id: string })
          .export_id;
        await markReady(id);
        const answering = (async () => {
          for (let attempt = 0; attempt < 40; attempt += 1) {
            const { rowCount } = await pool.query(
              `UPDATE exomem_cloud_exports
             SET download_url = $2,
                 download_url_expires_at = now() + $3::interval,
                 link_issued_at = GREATEST(clock_timestamp(), link_requested_at)
             WHERE export_id = $1 AND link_requested_at IS NOT NULL`,
              [id, url, lifetime]
            );
            if (rowCount) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })();
        const refused = await requestLink(alice, id, 4_000);
        await answering;
        assert.equal(refused.status, 502);
        const body = await refused.text();
        assert.equal(JSON.parse(body).error.code, "EXPORT_LINK_INVALID");
        assert.equal(body.includes("objects.example.test"), false);
      });
    }

    it("answers 410 for a link to an export past its expiry, and shows when it expired", async () => {
      const alice = await owner();
      const id = ((await json(await startExport(alice))).export as { export_id: string }).export_id;
      await markReady(id);
      await pool.query(
        "UPDATE exomem_cloud_exports SET ready_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE export_id = $1",
        [id]
      );
      const gone = await requestLink(alice, id);
      assert.equal(gone.status, 410);
      assert.equal(((await json(gone)).error as { code: string }).code, "EXPORT_EXPIRED");
      // Home says when the export was deleted.
      const shown = await handleCloudExportsRequest(
        browserRequest(alice, "GET", "/api/exomem/cloud/exports"),
        { env: ENV }
      );
      const expiredExport = (await json(shown)).export as { state: string; expires_at: string };
      assert.equal(expiredExport.state, "expired");
      const stored = await pool.query(
        "SELECT expires_at FROM exomem_cloud_exports WHERE export_id = $1",
        [id]
      );
      assert.equal(expiredExport.expires_at, stored.rows[0].expires_at.toISOString());
    });
    it("serves the owner's Cloud bearer the same export API as Home, with the archive digest", async () => {
      const alice = await owner();
      const token = await mintCliToken(alice);

      const none = await handleCloudExportsRequest(
        bearerRequest(token, "GET", "/api/exomem/cloud/exports"),
        { env: ENV }
      );
      assert.equal(none.status, 200);
      assert.equal(cloudExportReply.parse(await none.json()).export.state, "none");

      const exportId = randomUUID();
      const started = await handleCloudExportsRequest(
        bearerRequest(token, "POST", "/api/exomem/cloud/exports", { export_id: exportId }),
        { env: ENV }
      );
      assert.equal(started.status, 201);
      assert.equal(cloudExportReply.parse(await started.json()).export.state, "packing");
      await markReady(exportId);

      const shown = await handleCloudExportsRequest(
        bearerRequest(token, "GET", "/api/exomem/cloud/exports"),
        { env: ENV }
      );
      const ready = cloudExportReply.parse(await shown.json()).export;
      assert.equal(ready.state, "ready");
      assert.equal(ready.archive_bytes, 2048);
      assert.equal(ready.archive_sha256, "b".repeat(64));

      // The controller answers the link request while the call waits, as cellctl writes it.
      const answering = (async () => {
        for (let attempt = 0; attempt < 80; attempt += 1) {
          const { rowCount } = await pool.query(
            `UPDATE exomem_cloud_exports
             SET download_url = 'https://objects.example.test/archive',
                 download_url_expires_at = now() + interval '5 minutes',
                 link_issued_at = GREATEST(clock_timestamp(), link_requested_at)
             WHERE export_id = $1 AND link_requested_at IS NOT NULL`,
            [exportId]
          );
          if (rowCount) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })();
      const link = await handleCloudExportLinkRequest(
        bearerRequest(token, "POST", `/api/exomem/cloud/exports/${exportId}/link`),
        exportId,
        { env: ENV, linkWaitMs: 4_000 }
      );
      await answering;
      assert.equal(link.status, 200);
      assert.equal((await json(link)).url, "https://objects.example.test/archive");
      assert.equal(link.headers.get("referrer-policy"), "no-referrer");
    });

    it("refuses another tenant's, a wrong-resource and a single-scope bearer on every export route", async () => {
      const readyExport = async (who: Owner) => {
        const id = ((await json(await startExport(who))).export as { export_id: string }).export_id;
        await markReady(id);
        return id;
      };
      const exportRoutes = async (token: string, exportId: string) => {
        const read = await handleCloudExportsRequest(
          bearerRequest(token, "GET", "/api/exomem/cloud/exports"),
          { env: ENV }
        );
        const create = await handleCloudExportsRequest(
          bearerRequest(token, "POST", "/api/exomem/cloud/exports", {}),
          { env: ENV }
        );
        const link = await handleCloudExportLinkRequest(
          bearerRequest(token, "POST", `/api/exomem/cloud/exports/${exportId}/link`),
          exportId,
          { env: ENV, linkWaitMs: 100 }
        );
        return { read, create, link };
      };
      const linkRequestedAt = async (exportId: string) =>
        (
          await pool.query(
            "SELECT link_requested_at FROM exomem_cloud_exports WHERE export_id = $1",
            [exportId]
          )
        ).rows[0].link_requested_at;

      // Another tenant's valid token sees no export and cannot ask for the link.
      const alice = await owner();
      const aliceExport = await readyExport(alice);
      const bob = await owner();
      const bobToken = await mintCliToken(bob);
      const crossTenant = await exportRoutes(bobToken, aliceExport);
      assert.equal(crossTenant.link.status, 404);
      assert.equal(cloudExportReply.parse(await crossTenant.read.json()).export.state, "none");
      assert.equal(await linkRequestedAt(aliceExport), null);

      // The owner's own token is refused when its resource or its scopes are wrong. An unknown token never authenticates.
      const deficient = [
        { options: { resource: "https://other.example.test/mcp" }, status: 401 },
        { options: { scopes: ["exomem.read"] }, status: 403 },
        { options: { scopes: ["exomem.write"] }, status: 403 },
      ];
      for (const { options, status } of deficient) {
        const who = await owner();
        const exportId = await readyExport(who);
        const refused = await exportRoutes(await mintCliToken(who, options), exportId);
        assert.deepEqual(
          [refused.read.status, refused.create.status, refused.link.status],
          [status, status, status],
          JSON.stringify(options)
        );
        assert.equal(await linkRequestedAt(exportId), null);
      }
      const unknown = await exportRoutes("not-a-token", aliceExport);
      assert.deepEqual(
        [unknown.read.status, unknown.create.status, unknown.link.status],
        [401, 401, 401]
      );
      assert.match(unknown.read.headers.get("www-authenticate")!, /resource_metadata/);
    });

    it("keeps the browser session's CSRF proof and never borrows its cookies after a bearer failure", async () => {
      const alice = await owner();
      const exportId = ((await json(await startExport(alice))).export as { export_id: string })
        .export_id;
      await markReady(exportId);
      const cookies = `exomem_session=${alice.cookie}; exomem_csrf=${alice.csrf}`;
      const browser = {
        cookie: cookies,
        origin: "https://app.example.test",
        host: "app.example.test",
      };
      const post = (path: string, headers: Record<string, string>) =>
        new Request(`https://app.example.test${path}`, {
          method: "POST",
          headers: { ...browser, "content-type": "application/json", ...headers },
          body: "{}",
        });
      const linkPath = `/api/exomem/cloud/exports/${exportId}/link`;

      assert.equal(
        (await handleCloudExportsRequest(post("/api/exomem/cloud/exports", {}), { env: ENV }))
          .status,
        403
      );
      assert.equal(
        (
          await handleCloudExportLinkRequest(post(linkPath, {}), exportId, {
            env: ENV,
            linkWaitMs: 100,
          })
        ).status,
        403
      );
      const borrowed = await handleCloudExportsRequest(
        post("/api/exomem/cloud/exports", {
          "x-exomem-csrf": alice.csrf,
          authorization: "Bearer invalid",
        }),
        { env: ENV }
      );
      assert.equal(borrowed.status, 401);
    });
  });

  describe("storage", () => {
    it("tells a cell that served before from a new one by the image cellctl recorded", async () => {
      for (const [image, code] of [
        [undefined, "CELL_RETURNING"],
        [null, "CELL_PREPARING"],
      ] as const) {
        const who = await owner({ ready: false, image });
        await pool.query(
          "UPDATE exomem_cloud_cells SET observed_state = 'provisioning' WHERE cell_id = $1",
          [who.cellId]
        );
        assert.equal((await getOwnerCloudHomeStatus(who.tenantId)).status.code, code);
      }
    });

    it("reports custody and retained-copy evidence without changing cell availability", async () => {
      const alice = await owner();
      const before = await getOwnerCloudHomeStatus(alice.tenantId);
      assert.equal(before.custody.observation, null);
      const observation = {
        volume: "legacy-shared-key",
        scratch: "configured",
        node_swap: "unknown",
      };
      await pool.query(
        "UPDATE exomem_cloud_cells SET custody_observation=$2::jsonb,content_keys_retired_at='2026-10-20T03:00:00Z' WHERE cell_id=$1",
        [alice.cellId, JSON.stringify(observation)]
      );
      const after = await getOwnerCloudHomeStatus(alice.tenantId);
      assert.deepEqual(after.status, before.status);
      assert.deepEqual(after.custody.observation, observation);
      assert.equal(after.custody.content_keys_retired_at, "2026-10-20T03:00:00.000Z");
      assert.equal(after.custody.keys_expire_at, null);
      assert.equal(after.custody.backup_expires_at, null);
      assert.equal(after.custody.retention_sources, null);
    });

    it("reports the backup expiry forecast before the backup bucket is confirmed empty", async () => {
      const alice = await owner();
      await pool.query(
        "UPDATE exomem_cloud_cells SET desired_state='deleted', last_live_key_destroyed_at='2026-12-01T00:00:00Z', custody_observation=$2::jsonb WHERE cell_id=$1",
        [alice.cellId, JSON.stringify({ backup_expires_at: "2027-01-03T00:00:00+00:00" })]
      );

      const { custody } = await getOwnerCloudHomeStatus(alice.tenantId);
      assert.equal(custody.backup_expires_at, "2027-01-03T00:00:00.000Z");
      assert.equal(custody.backup_absent_at, null);
      assert.equal(custody.keys_expire_at, null);
    });

    it("reports a deleted cell's copies expired from the evidence cellctl recorded, not from the date alone", async () => {
      const alice = await owner();
      const sources = [
        { kind: "cluster_datastore", source: "datastore-snapshots", retention_seconds: 2_678_400 },
        { kind: "object_versions", source: "cell-data", retention_seconds: 2_678_400 },
      ];
      await pool.query(
        "UPDATE exomem_cloud_cells SET last_live_key_destroyed_at='2026-10-01T00:00:00Z',key_retention_sources=$2::jsonb,keys_expire_at='2026-11-01T00:00:00Z',backup_absent_at='2026-10-20T00:00:00Z' WHERE cell_id=$1",
        [alice.cellId, JSON.stringify(sources)]
      );
      const waiting = await getOwnerCloudHomeStatus(alice.tenantId);
      assert.deepEqual(waiting.custody.copies, {
        state: "pending",
        expire_at: "2026-11-01T00:00:00.000Z",
        may_remain_in: ["cluster_datastore"],
      });
      await pool.query(
        "UPDATE exomem_cloud_cells SET node_snapshots_cleared_at='2026-10-02T00:00:00Z' WHERE cell_id=$1",
        [alice.cellId]
      );
      const expired = await getOwnerCloudHomeStatus(alice.tenantId);
      assert.deepEqual(expired.custody.copies, {
        state: "expired",
        expired_at: "2026-11-01T00:00:00.000Z",
      });
      assert.equal(expired.custody.node_snapshots_cleared_at, "2026-10-02T00:00:00.000Z");
    });

    it("reports measured storage when cellctl has reported it, unknown before, and refuses an impossible report", async () => {
      const alice = await owner();
      assert.deepEqual((await getOwnerCloudHomeStatus(alice.tenantId)).storage, {
        state: "unknown",
      });

      await pool.query(
        "UPDATE exomem_cloud_cells SET used_bytes = 1288490189, filesystem_bytes = 10737418240, usage_observed_at = '2026-10-12T03:00:00Z' WHERE cell_id = $1",
        [alice.cellId]
      );
      assert.deepEqual((await getOwnerCloudHomeStatus(alice.tenantId)).storage, {
        state: "known",
        used_bytes: 1288490189,
        filesystem_bytes: 10737418240,
        observed_at: "2026-10-12T03:00:00.000Z",
      });
      await assert.rejects(
        pool.query(
          "UPDATE exomem_cloud_cells SET used_bytes = 11, filesystem_bytes = 10 WHERE cell_id = $1",
          [alice.cellId]
        ),
        /exomem_cloud_cells_usage_check/
      );
    });

    it("reports the vault and media figures each against its own limit, unknown as unknown, and refuses a figure with no read time", async () => {
      const alice = await owner();
      await pool.query(
        "UPDATE exomem_cloud_cells SET used_bytes = 5000000000, filesystem_bytes = 10737418240, usage_observed_at = '2026-10-12T03:00:00Z' WHERE cell_id = $1",
        [alice.cellId]
      );
      // Every media column NULL: the cell has no media store and the storage reads as before.
      assert.deepEqual((await getOwnerCloudHomeStatus(alice.tenantId)).storage, {
        state: "known",
        used_bytes: 5000000000,
        filesystem_bytes: 10737418240,
        observed_at: "2026-10-12T03:00:00.000Z",
      });

      await pool.query(
        `UPDATE exomem_cloud_cells SET vault_used_bytes = 1288490189, media_used_bytes = 3500000000,
           media_allowance_bytes = 100000000000, media_usage_observed_at = '2026-10-12T04:00:00Z'
         WHERE cell_id = $1`,
        [alice.cellId]
      );
      const known = (await getOwnerCloudHomeStatus(alice.tenantId)).storage;
      assert.deepEqual(known.media, {
        observed_at: "2026-10-12T04:00:00.000Z",
        vault: { state: "known", used_bytes: 1288490189, limit_bytes: 10737418240 },
        media: { state: "known", used_bytes: 3500000000, limit_bytes: 100000000000 },
      });

      // A figure cellctl could not read is unknown, never 0, while the other stays known.
      await pool.query(
        "UPDATE exomem_cloud_cells SET media_used_bytes = NULL, media_allowance_bytes = NULL WHERE cell_id = $1",
        [alice.cellId]
      );
      const partial = (await getOwnerCloudHomeStatus(alice.tenantId)).storage.media;
      assert.deepEqual(partial?.media, { state: "unknown" });
      assert.equal(partial?.vault.state, "known");

      await assert.rejects(
        pool.query(
          "UPDATE exomem_cloud_cells SET media_usage_observed_at = NULL WHERE cell_id = $1",
          [alice.cellId]
        ),
        /exomem_cloud_cells_media_usage_check/
      );
      await assert.rejects(
        pool.query("UPDATE exomem_cloud_cells SET media_used_bytes = -1 WHERE cell_id = $1", [
          alice.cellId,
        ]),
        /exomem_cloud_cells_media_usage_bounds_check/
      );
      // cellctl turns the media store off by writing all four back to NULL.
      await pool.query(
        `UPDATE exomem_cloud_cells SET vault_used_bytes = NULL, media_used_bytes = NULL,
           media_allowance_bytes = NULL, media_usage_observed_at = NULL WHERE cell_id = $1`,
        [alice.cellId]
      );
      assert.equal((await getOwnerCloudHomeStatus(alice.tenantId)).storage.media, undefined);
    });
  });
});
