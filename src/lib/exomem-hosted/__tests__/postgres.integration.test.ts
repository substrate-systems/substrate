import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { mailboxProvenSession } from "./sign-in-factor-fixtures";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  claimMagicLinkDelivery,
  clearExomemCheckoutTransaction,
  consumeDeletionConfirmationAtomic,
  createDeletionConfirmationToken,
  createMagicAccessToken,
  findExomemSessionByDigest,
  giveBackRateLimit,
  markMagicLinkDeliverySent,
  pruneStaleRateLimitBuckets,
  rateLimitHasRoom,
  rateLimitResetSeconds,
  recordExomemCheckoutTransaction,
  redeemMagicAccessTokenAtomic,
  releaseMagicLinkDelivery,
  revokeExomemSession,
  takeRateLimit,
  type ExomemSql,
} from "../db";
import { requestExomemEmailChange, completeExomemEmailChange } from "../email-change";
import { decryptSecret } from "../security";
import { createSqlExomemPaddleEventStore, type ExomemPaddleSql } from "../paddle-event-store";
import type { ExomemPaddleEventApplication } from "../paddle-webhook";
import {
  claimPaddleReconciliationTargets,
  releasePaddleReconciliationLease,
} from "../paddle-reconciliation-runtime";

// A past_due event seals email 04's payload inside the Paddle projection.
process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";

async function waitForBlockedQuery(pool: Pool, marker: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await pool.query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_stat_activity
         WHERE pid <> pg_backend_pid()
           AND query LIKE $1
           AND wait_event_type = 'Lock'
       ) AS waiting`,
      [`%${marker}%`]
    );
    if (result.rows[0]?.waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`query did not block on ${marker}`);
}

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    const text = strings.reduce(
      (query, part, index) => query + part + (index < values.length ? `$${index + 1}` : ""),
      ""
    );
    const result = await client.query(text, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  };
}

function paidActivationApplication(input: {
  eventId: string;
  transactionId: string;
}): ExomemPaddleEventApplication {
  return {
    eventId: input.eventId,
    eventType: "subscription.created",
    environment: "sandbox",
    origin: "webhook",
    revision: {
      occurredAt: "2026-07-13T06:13:03.661Z",
      eventId: input.eventId,
    },
    correlation: {
      productKey: "exomem-hosted",
      userId: USER,
      tenantId: TENANT,
    },
    sourceState: "active",
    capabilities: ["capture", "recall", "export"],
    resourceLimits: {
      storageBytes: 5 * 1024 * 1024 * 1024,
      uploadBytes: 100 * 1024 * 1024,
      workerCount: 0,
    },
    providerReferences: {
      customerId: `ctm_${input.eventId}`,
      subscriptionId: `sub_${input.eventId}`,
      transactionId: input.transactionId,
      productId: "pro_atomic_fresh",
      priceId: "pri_atomic_fresh",
    },
    subscriptionCarriesFriendPrice: false,
    subscriptionFacts: {
      priceName: null,
      nextBilledAt: null,
      discountId: null,
      scheduledChangeAt: null,
    },
  };
}


/** Digests for the second step and the recovery session that a redeem opens for an account with a factor. */
function secondStepDigests() {
  return { pendingDigest: randomBytes(32), recoverySessionDigest: randomBytes(32), recoveryCsrfDigest: randomBytes(32) };
}

describe("real PostgreSQL hosted contracts", { skip: !DATABASE_URL }, () => {
  let pool: Pool;

  async function interactiveTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await callback(taggedSql(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  // Own schema, own migrations, like every other suite in this CI step. This one used
  // to assume a hand-migrated `public`, which was invisible for as long as it never ran
  // in CI; the isolation also keeps its `TRUNCATE ... CASCADE` off other suites' rows
  // when the runner schedules them together.
  before(async () => {
    const schema = `hosted_contracts_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(DATABASE_URL!);
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(DATABASE_URL!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString(), max: 12 });
    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(interactiveTransaction);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE TABLE exomem_users, users CASCADE");
    await pool.query("TRUNCATE TABLE exomem_oauth_clients CASCADE");
    await pool.query("TRUNCATE TABLE rate_limit_events");
    await pool.query("TRUNCATE TABLE exomem_rate_limit_buckets");
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.end();
  });

  it("serializes a burst so the rate limit cannot over-admit", async () => {
    const admitted = await Promise.all(
      Array.from({ length: 20 }, () =>
        takeRateLimit({
          scope: "exomem:postgres-integration",
          keyDigest: "a".repeat(64),
          limit: 5,
          windowSeconds: 60,
        })
      )
    );
    assert.equal(admitted.filter(Boolean).length, 5);
    const count = await pool.query<{ admitted_count: number }>(
      "SELECT admitted_count FROM exomem_rate_limit_buckets WHERE scope = $1",
      ["exomem:postgres-integration"]
    );
    assert.equal(count.rows[0]?.admitted_count, 5);
  });

  // A limit that counts only failures reads the bucket before each attempt. If
  // the read disagreed with the take, a lapsed window would refuse forever, or a
  // full one would admit.
  it("reads a bucket's room as the next take would find it", async () => {
    const bucket = {
      scope: "exomem:postgres-integration-room",
      keyDigest: "c".repeat(64),
      limit: 2,
      windowSeconds: 60,
    };
    assert.equal(await rateLimitHasRoom(bucket), true, "a missing bucket has room");
    await takeRateLimit(bucket);
    assert.equal(await rateLimitHasRoom(bucket), true);
    await takeRateLimit(bucket);
    assert.equal(await rateLimitHasRoom(bucket), false, "a full window has none");
    assert.equal(await takeRateLimit(bucket), false);
    await pool.query(
      "UPDATE exomem_rate_limit_buckets SET window_started_at = now() - interval '61 seconds' WHERE scope = $1",
      [bucket.scope]
    );
    assert.equal(await rateLimitHasRoom(bucket), true, "a lapsed window has room again");
    assert.equal(await takeRateLimit(bucket), true);
  });

  // Catches a give-back that reads one snapshot: people behind one network address who sign in at
  // once each give back a unit, only some landed, and their right codes filled the failure budget.
  it("gives back every unit when the give-backs arrive at once", async () => {
    const bucket = {
      scope: "exomem:postgres-integration-give-back",
      keyDigest: "d".repeat(64),
      limit: 20,
      windowSeconds: 60,
    };
    for (let take = 0; take < 6; take += 1) assert.equal(await takeRateLimit(bucket), true);
    await Promise.all(Array.from({ length: 6 }, () => giveBackRateLimit(bucket)));
    const { rows } = await pool.query(
      "SELECT admitted_count FROM exomem_rate_limit_buckets WHERE scope = $1",
      [bucket.scope]
    );
    assert.deepEqual(rows, [], "the bucket is gone, as no unit is left");
  });

  // A refused registration tells the assistant how long to wait. A wrong wait either sends it back
  // while the window is still spent or leaves it idle after the window has ended.
  it("reads the seconds a bucket's window has left, within one and the window", async () => {
    const bucket = {
      scope: "exomem:postgres-integration-reset",
      keyDigest: "d".repeat(64),
      limit: 1,
      windowSeconds: 600,
    };
    assert.equal(await rateLimitResetSeconds(bucket), 1, "a missing bucket has no wait left");
    await takeRateLimit(bucket);
    const fresh = await rateLimitResetSeconds(bucket);
    assert.ok(
      fresh >= 599 && fresh <= 600,
      `a fresh window has about all of it left, got ${fresh}`
    );
    await pool.query(
      "UPDATE exomem_rate_limit_buckets SET window_started_at = now() - interval '590 seconds' WHERE scope = $1",
      [bucket.scope]
    );
    const late = await rateLimitResetSeconds(bucket);
    assert.ok(
      late >= 9 && late <= 10,
      `a window that began 590 seconds ago has about 10 left, got ${late}`
    );
    await pool.query(
      "UPDATE exomem_rate_limit_buckets SET window_started_at = now() - interval '700 seconds' WHERE scope = $1",
      [bucket.scope]
    );
    assert.equal(
      await rateLimitResetSeconds(bucket),
      1,
      "a lapsed window waits one second at most"
    );
  });

  it("prunes only stale limiter buckets in bounded batches", async () => {
    await pool.query(
      `INSERT INTO exomem_rate_limit_buckets
         (scope, key_digest, window_started_at, admitted_count, updated_at)
       VALUES
         ('stale', $1, now() - interval '3 hours', 1, now() - interval '3 hours'),
         ('fresh', $2, now(), 1, now())`,
      ["a".repeat(64), "b".repeat(64)]
    );
    assert.equal(await pruneStaleRateLimitBuckets(2 * 60 * 60, 1), 1);
    const rows = await pool.query<{ scope: string }>(
      "SELECT scope FROM exomem_rate_limit_buckets ORDER BY scope"
    );
    assert.deepEqual(rows.rows, [{ scope: "fresh" }]);
  });

  it("commits a fresh Paddle projection with a terminal receipt so retries are duplicates", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'provisioning', 'running')`,
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_entitlements (
         tenant_id, source, source_state, effective_state,
         capabilities, resource_limits, provider_environment, provider_transaction_ref
       ) VALUES ($1, 'paddle', 'awaiting_checkout', 'provisioning', '[]', '{}', 'sandbox', $2)`,
      [TENANT, "txn_atomic_fresh"]
    );
    const sql: ExomemPaddleSql = async (strings, ...values) => {
      const text = strings.reduce(
        (query, part, index) => query + part + (index < values.length ? `$${index + 1}` : ""),
        ""
      );
      const result = await pool.query(text, values);
      return { rows: result.rows, rowCount: result.rowCount ?? 0 };
    };
    const store = createSqlExomemPaddleEventStore(sql);
    const application = paidActivationApplication({
      eventId: "evt_atomic_fresh",
      transactionId: "txn_atomic_fresh",
    });

    assert.deepEqual(await store.applyVerifiedEventAndMarkProcessedAtomically(application), {
      outcome: "applied",
    });
    assert.deepEqual(await store.applyVerifiedEventAndMarkProcessedAtomically(application), {
      outcome: "duplicate",
    });

    const receipt = await pool.query<{
      disposition: string;
      applied_at: Date | null;
      receipt_count: string;
    }>(
      `SELECT disposition, applied_at,
              count(*) OVER ()::text AS receipt_count
         FROM exomem_paddle_events
        WHERE paddle_event_id = $1`,
      [application.eventId]
    );
    assert.equal(receipt.rows[0]?.disposition, "applied");
    assert.ok(receipt.rows[0]?.applied_at);
    assert.equal(receipt.rows[0]?.receipt_count, "1");
    const entitlement = await pool.query<{
      source_state: string;
      effective_state: string;
      provider_subscription_ref: string | null;
    }>(
      `SELECT source_state, effective_state, provider_subscription_ref
         FROM exomem_entitlements
        WHERE tenant_id = $1`,
      [TENANT]
    );
    assert.deepEqual(entitlement.rows[0], {
      source_state: "active",
      effective_state: "provisioning",
      provider_subscription_ref: "sub_evt_atomic_fresh",
    });
  });

  it("serializes checkout binding against deletion on the tenant row", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_entitlements (
         tenant_id, source, source_state, effective_state, capabilities, resource_limits
       ) VALUES ($1, 'paddle', 'awaiting_checkout', 'provisioning', '[]', '{}')`,
      [TENANT]
    );

    const deletion = await pool.connect();
    try {
      await deletion.query("BEGIN");
      await deletion.query(
        `UPDATE exomem_tenants
            SET status = 'deletion_pending', desired_state = 'deleted'
          WHERE id = $1`,
        [TENANT]
      );
      const record = recordExomemCheckoutTransaction({
        userId: USER,
        tenantId: TENANT,
        transactionId: `txn_${"a".repeat(26)}`,
        environment: "sandbox",
      });
      await waitForBlockedQuery(pool, "exomem:record-checkout-transaction");
      await deletion.query("COMMIT");
      assert.equal(await record, false);
    } finally {
      await deletion.query("ROLLBACK").catch(() => undefined);
      deletion.release();
    }

    const state = await pool.query<{ provider_transaction_ref: string | null }>(
      "SELECT provider_transaction_ref FROM exomem_entitlements WHERE tenant_id = $1",
      [TENANT]
    );
    assert.equal(state.rows[0]?.provider_transaction_ref, null);
  });

  it("retains a bind-first checkout for deletion cancellation", async () => {
    const transactionId = `txn_${"b".repeat(26)}`;
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_entitlements (
         tenant_id, source, source_state, effective_state, capabilities, resource_limits
       ) VALUES ($1, 'paddle', 'awaiting_checkout', 'provisioning', '[]', '{}')`,
      [TENANT]
    );

    assert.equal(
      await recordExomemCheckoutTransaction({
        userId: USER,
        tenantId: TENANT,
        transactionId,
        environment: "sandbox",
      }),
      true
    );
    await pool.query(
      `UPDATE exomem_tenants
          SET status = 'deletion_pending', desired_state = 'deleted'
        WHERE id = $1`,
      [TENANT]
    );
    const state = await pool.query<{
      provider_environment: string;
      provider_transaction_ref: string;
      source_state: string;
    }>(
      `SELECT provider_environment, provider_transaction_ref, source_state
       FROM exomem_entitlements WHERE tenant_id = $1`,
      [TENANT]
    );
    assert.deepEqual(state.rows[0], {
      provider_environment: "sandbox",
      provider_transaction_ref: transactionId,
      source_state: "checkout_pending",
    });
  });

  it("does not clear checkout state over a concurrently promoted subscription", async () => {
    const transactionId = `txn_${"c".repeat(26)}`;
    const subscriptionId = `sub_${"d".repeat(26)}`;
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_entitlements (
         tenant_id, source, source_state, effective_state, capabilities, resource_limits,
         source_revision, provider_environment, provider_transaction_ref
       ) VALUES ($1, 'paddle', 'checkout_pending', 'provisioning', '[]', '{}',
                 'before-promotion', 'sandbox', $2)`,
      [TENANT, transactionId]
    );
    await pool.query(
      `UPDATE exomem_entitlements
          SET provider_subscription_ref = $1, source_revision = 'after-promotion'
        WHERE tenant_id = $2`,
      [subscriptionId, TENANT]
    );

    assert.equal(
      await clearExomemCheckoutTransaction({
        userId: USER,
        tenantId: TENANT,
        transactionId,
        environment: "sandbox",
      }),
      false
    );
    const retained = await pool.query<{
      provider_subscription_ref: string;
      provider_transaction_ref: string;
      source_revision: string;
    }>(
      `SELECT provider_subscription_ref, provider_transaction_ref, source_revision
       FROM exomem_entitlements WHERE tenant_id = $1`,
      [TENANT]
    );
    assert.deepEqual(retained.rows[0], {
      provider_subscription_ref: subscriptionId,
      provider_transaction_ref: transactionId,
      source_revision: "after-promotion",
    });
  });

  it("advances Paddle source state without reopening a deletion-pending entitlement", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'deletion_pending', 'deleted')`,
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_entitlements (
         tenant_id, source, source_state, effective_state,
         capabilities, resource_limits, source_revision, source_occurred_at,
         provider_environment, provider_subscription_ref
       ) VALUES (
         $1, 'paddle', 'cancelled', 'deleted', '[]', '{}',
         'evt_before_deletion', '2026-07-13T06:20:00Z', 'sandbox', $2
       )`,
      [TENANT, "sub_deletion_pending"]
    );
    const sql: ExomemPaddleSql = async (strings, ...values) => {
      const text = strings.reduce(
        (query, part, index) => query + part + (index < values.length ? `$${index + 1}` : ""),
        ""
      );
      const result = await pool.query(text, values);
      return { rows: result.rows, rowCount: result.rowCount ?? 0 };
    };
    const store = createSqlExomemPaddleEventStore(sql);

    assert.deepEqual(
      await store.applyVerifiedEventAndMarkProcessedAtomically({
        eventId: "evt_after_deletion_started",
        eventType: "subscription.updated",
        environment: "sandbox",
        origin: "webhook",
        revision: {
          occurredAt: "2026-07-13T06:30:00Z",
          eventId: "evt_after_deletion_started",
        },
        correlation: {
          productKey: "exomem-hosted",
          userId: USER,
          tenantId: TENANT,
        },
        sourceState: "active",
        capabilities: ["capture", "recall", "export"],
        resourceLimits: {
          storageBytes: 5 * 1024 * 1024 * 1024,
          uploadBytes: 100 * 1024 * 1024,
          workerCount: 0,
        },
        providerReferences: {
          customerId: "ctm_after_deletion_started",
          subscriptionId: "sub_deletion_pending",
          transactionId: null,
          productId: "pro_after_deletion_started",
          priceId: "pri_after_deletion_started",
        },
        subscriptionCarriesFriendPrice: false,
        subscriptionFacts: {
          priceName: null,
          nextBilledAt: null,
          discountId: null,
          scheduledChangeAt: null,
        },
      }),
      { outcome: "applied" }
    );

    const entitlement = await pool.query<{
      source_state: string;
      source_revision: string | null;
      effective_state: string;
      capabilities: string[];
    }>(
      `SELECT source_state, source_revision, effective_state, capabilities
         FROM exomem_entitlements
        WHERE tenant_id = $1`,
      [TENANT]
    );
    assert.deepEqual(entitlement.rows[0], {
      source_state: "active",
      source_revision: "evt_after_deletion_started",
      effective_state: "deleted",
      capabilities: [],
    });

    assert.deepEqual(
      await store.applyVerifiedEventAndMarkProcessedAtomically({
        eventId: `reconcile:${TENANT}:2026-07-13T06:40:00Z`,
        eventType: "subscription.reconciled",
        environment: "sandbox",
        origin: "reconciliation",
        revision: {
          occurredAt: "2026-07-13T06:40:00Z",
          eventId: `reconcile:${TENANT}:2026-07-13T06:40:00Z`,
        },
        correlation: {
          productKey: "exomem-hosted",
          userId: USER,
          tenantId: TENANT,
        },
        sourceState: "past_due",
        capabilities: ["capture", "recall", "export"],
        resourceLimits: {
          storageBytes: 5 * 1024 * 1024 * 1024,
          uploadBytes: 100 * 1024 * 1024,
          workerCount: 0,
        },
        providerReferences: {
          customerId: "ctm_reconciliation_must_not_project",
          subscriptionId: "sub_deletion_pending",
          transactionId: null,
          productId: "pro_reconciliation_must_not_project",
          priceId: null,
        },
        subscriptionCarriesFriendPrice: false,
        subscriptionFacts: {
          priceName: null,
          nextBilledAt: null,
          discountId: null,
          scheduledChangeAt: null,
        },
      }),
      { outcome: "ignored" }
    );

    const afterReconciliation = await pool.query<{
      source_state: string;
      source_revision: string | null;
      effective_state: string;
      capabilities: string[];
      provider_customer_ref: string | null;
    }>(
      `SELECT source_state, source_revision, effective_state, capabilities,
              provider_customer_ref
         FROM exomem_entitlements
        WHERE tenant_id = $1`,
      [TENANT]
    );
    assert.deepEqual(afterReconciliation.rows[0], {
      source_state: "active",
      source_revision: "evt_after_deletion_started",
      effective_state: "deleted",
      capabilities: [],
      provider_customer_ref: "ctm_after_deletion_started",
    });
    const ignoredReceipt = await pool.query<{ disposition: string; error_code: string | null }>(
      `SELECT disposition, error_code
         FROM exomem_paddle_events
        WHERE paddle_event_id = $1`,
      [`reconcile:${TENANT}:2026-07-13T06:40:00Z`]
    );
    assert.deepEqual(ignoredReceipt.rows[0], {
      disposition: "ignored",
      error_code: null,
    });
  });

  it("leases each due Paddle subscription once and excludes future or deleting tenants", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_entitlements (
         tenant_id, source, source_state, effective_state,
         capabilities, resource_limits, provider_environment, provider_subscription_ref
       ) VALUES ($1, 'paddle', 'active', 'active', '[]', '{}', 'sandbox', $2)`,
      [TENANT, "sub_reconciliation_lease"]
    );
    const sql: ExomemPaddleSql = async (strings, ...values) => {
      const text = strings.reduce(
        (query, part, index) => query + part + (index < values.length ? `$${index + 1}` : ""),
        ""
      );
      const result = await pool.query(text, values);
      return { rows: result.rows, rowCount: result.rowCount ?? 0 };
    };
    const firstOwner = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const secondOwner = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const claims = await Promise.all([
      claimPaddleReconciliationTargets(
        { limit: 1, leaseOwner: firstOwner, leaseMs: 30_000, environment: "sandbox" },
        sql
      ),
      claimPaddleReconciliationTargets(
        { limit: 1, leaseOwner: secondOwner, leaseMs: 30_000, environment: "sandbox" },
        sql
      ),
    ]);
    assert.equal(claims.flat().length, 1);
    const winningIndex = claims.findIndex((claim) => claim.length === 1);
    assert.notEqual(winningIndex, -1);
    const winner = winningIndex === 0 ? firstOwner : secondOwner;
    const winningTarget = claims[winningIndex]?.[0];
    assert.ok(winningTarget);
    assert.equal(
      await releasePaddleReconciliationLease({ target: winningTarget, leaseOwner: winner }, sql),
      true
    );

    await pool.query(
      `UPDATE exomem_entitlements
          SET provider_reconcile_after = now() + interval '1 hour'
        WHERE tenant_id = $1`,
      [TENANT]
    );
    assert.deepEqual(
      await claimPaddleReconciliationTargets(
        { limit: 1, leaseOwner: firstOwner, leaseMs: 30_000, environment: "sandbox" },
        sql
      ),
      []
    );

    await pool.query(
      `UPDATE exomem_entitlements SET provider_reconcile_after = now() WHERE tenant_id = $1`,
      [TENANT]
    );
    await pool.query(
      `UPDATE exomem_tenants
          SET status = 'deletion_pending', desired_state = 'deleted'
        WHERE id = $1`,
      [TENANT]
    );
    assert.deepEqual(
      await claimPaddleReconciliationTargets(
        { limit: 1, leaseOwner: firstOwner, leaseMs: 30_000, environment: "sandbox" },
        sql
      ),
      []
    );
  });

  it("creates token plus encrypted outbox atomically and leases it once", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    const tokenDigest = Buffer.alloc(32, 0x51);
    const created = await createMagicAccessToken({
      emailNormalized: "owner@example.com",
      tokenDigest,
      browserChallengeDigest: Buffer.alloc(32, 0x52),
      expiresAt: new Date(Date.now() + 15 * 60_000),
      deliverySecretCiphertext: {
        version: 1,
        algorithm: "A256GCM",
        iv: "opaque-iv",
        ciphertext: "opaque-ciphertext",
        tag: "opaque-tag",
      },
    });
    assert.ok(created);
    const queued = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM exomem_access_delivery_outbox"
    );
    assert.equal(queued.rows[0]?.count, "1");
    assert.equal(
      await claimMagicLinkDelivery({ leaseOwner: randomUUID(), deliveryId: randomUUID() }),
      null,
      "a targeted claim must never fall back to an unrelated eligible row"
    );

    const claims = await Promise.all([
      claimMagicLinkDelivery({
        leaseOwner: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        deliveryId: created.deliveryId,
      }),
      claimMagicLinkDelivery({ leaseOwner: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);
    const claim = claims.find(Boolean);
    assert.ok(claim);
    assert.equal(claim.deliveryId, created.deliveryId);

    assert.equal(
      await releaseMagicLinkDelivery({
        deliveryId: claim.deliveryId,
        leaseOwner:
          claims[0] === claim
            ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
            : "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        errorCode: "EMAIL_DELIVERY_UNAVAILABLE",
        terminal: false,
      }),
      "retry"
    );
    await pool.query(
      "UPDATE exomem_access_delivery_outbox SET next_attempt_at = now() WHERE id = $1",
      [claim.deliveryId]
    );
    const retried = await claimMagicLinkDelivery({
      leaseOwner: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    });
    assert.ok(retried);
    assert.equal(
      await markMagicLinkDeliverySent({
        deliveryId: retried.deliveryId,
        leaseOwner: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      }),
      true
    );
    const state = await pool.query<{ state: string; secret_ciphertext: unknown }>(
      "SELECT state, secret_ciphertext FROM exomem_access_delivery_outbox WHERE id = $1",
      [retried.deliveryId]
    );
    assert.deepEqual(state.rows[0], { state: "sent", secret_ciphertext: null });

    assert.equal(
      await redeemMagicAccessTokenAtomic({
        recordBrowser: async () => undefined,
        ...secondStepDigests(),
        tokenDigest,
        browserChallengeDigest: Buffer.alloc(32, 0x53),
        sessionDigest: Buffer.alloc(32, 0x54),
        csrfDigest: Buffer.alloc(32, 0x55),
        sessionExpiresAt: new Date(Date.now() + 60_000),
      }),
      null
    );
    const redeemed = await redeemMagicAccessTokenAtomic({
        recordBrowser: async () => undefined,
        ...secondStepDigests(),
      tokenDigest,
      browserChallengeDigest: Buffer.alloc(32, 0x52),
      sessionDigest: Buffer.alloc(32, 0x56),
      csrfDigest: Buffer.alloc(32, 0x57),
      sessionExpiresAt: new Date(Date.now() + 60_000),
    });
    assert.ok(redeemed);
    assert.equal(
      await redeemMagicAccessTokenAtomic({
        recordBrowser: async () => undefined,
        ...secondStepDigests(),
        tokenDigest,
        browserChallengeDigest: Buffer.alloc(32, 0x52),
        sessionDigest: Buffer.alloc(32, 0x58),
        csrfDigest: Buffer.alloc(32, 0x59),
        sessionExpiresAt: new Date(Date.now() + 60_000),
      }),
      null
    );
  });

  it("signs in only the browser that holds the challenge, and only once", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    const tokenDigest = randomBytes(32);
    const challenge = randomBytes(32);
    await pool.query(
      `INSERT INTO exomem_access_tokens
       (purpose, token_digest, browser_challenge_digest, magic_link_generation, user_id, tenant_id, expires_at, delivery_state)
       VALUES ('magic_link', $1, $2, 0, $3, $4, now() + interval '15 minutes', 'sent')`,
      [tokenDigest, challenge, USER, TENANT]
    );
    const attempt = (browserChallengeDigest: Buffer) =>
      redeemMagicAccessTokenAtomic({
        recordBrowser: async () => undefined,
        ...secondStepDigests(),
        tokenDigest,
        browserChallengeDigest,
        sessionDigest: randomBytes(32),
        csrfDigest: randomBytes(32),
        sessionExpiresAt: new Date(Date.now() + 60_000),
      });
    assert.equal(await attempt(randomBytes(32)), null, "another browser is refused");
    assert.equal(
      (await pool.query("SELECT consumed_at FROM exomem_access_tokens")).rows[0].consumed_at,
      null,
      "a refused browser consumes nothing"
    );
    const results = await Promise.all([attempt(challenge), attempt(challenge)]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(results.find(Boolean)?.tenantId, TENANT);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS count FROM exomem_sessions")).rows[0].count,
      1
    );
  });

  it("uses the canonical address for magic-link request, delivery and redemption while preserving an existing session", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "old@example.test"]);
    // The other product keeps its own identity row under the same id and address.
    await pool.query("INSERT INTO users (id, email) VALUES ($1, $2)", [USER, "old@example.test"]);
    await pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status) VALUES ($1, $2, 'active')",
      [TENANT, USER]
    );
    const sharedBefore = await pool.query("SELECT * FROM users WHERE id = $1", [USER]);
    const existingDigest = randomBytes(32);
    const existing = await pool.query(
      `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour') RETURNING id`,
      [USER, TENANT, existingDigest, randomBytes(32)]
    );
    const tokenDigest = randomBytes(32);
    const browserChallengeDigest = randomBytes(32);
    const input = {
      tokenDigest,
      browserChallengeDigest,
      expiresAt: new Date(Date.now() + 15 * 60_000),
      deliverySecretCiphertext: {
        version: 1 as const,
        algorithm: "A256GCM" as const,
        iv: "opaque-iv",
        ciphertext: "opaque-ciphertext",
        tag: "opaque-tag",
      },
    };
    const oldTokenDigest = randomBytes(32);
    const oldLink = await createMagicAccessToken({
      ...input,
      tokenDigest: oldTokenDigest,
      emailNormalized: "old@example.test",
    });
    assert.ok(oldLink);
    const oldLease = randomUUID();
    assert.ok(
      await claimMagicLinkDelivery({ leaseOwner: oldLease, deliveryId: oldLink.deliveryId })
    );
    assert.equal(
      await markMagicLinkDeliverySent({ deliveryId: oldLink.deliveryId, leaseOwner: oldLease }),
      true
    );
    await requestExomemEmailChange(
      await mailboxProvenSession(pool, { tenantId: TENANT, userId: USER }),
      "canonical@example.test"
    );
    const queuedChange = (
      await pool.query(
        "SELECT payload_ciphertext FROM exomem_email_outbox WHERE tenant_id = $1 AND kind = 'email_change_confirmation'",
        [TENANT]
      )
    ).rows[0]!;
    await completeExomemEmailChange(
      "confirm",
      JSON.parse(decryptSecret(queuedChange.payload_ciphertext).reveal()).token
    );
    assert.equal(
      await redeemMagicAccessTokenAtomic({
        recordBrowser: async () => undefined,
        ...secondStepDigests(),
        tokenDigest: oldTokenDigest,
        browserChallengeDigest,
        sessionDigest: randomBytes(32),
        csrfDigest: randomBytes(32),
        sessionExpiresAt: new Date(Date.now() + 60_000),
      }),
      null
    );
    assert.equal(
      await createMagicAccessToken({ ...input, emailNormalized: "old@example.test" }),
      null
    );
    const created = await createMagicAccessToken({
      ...input,
      emailNormalized: "canonical@example.test",
    });
    assert.ok(created);
    const leaseOwner = randomUUID();
    const delivery = await claimMagicLinkDelivery({ leaseOwner, deliveryId: created.deliveryId });
    assert.equal(delivery?.emailNormalized, "canonical@example.test");
    assert.equal(
      await markMagicLinkDeliverySent({ deliveryId: created.deliveryId, leaseOwner }),
      true
    );
    const redemption = {
      ...secondStepDigests(),
      recordBrowser: async () => undefined,
      tokenDigest,
      browserChallengeDigest,
      sessionDigest: randomBytes(32),
      csrfDigest: randomBytes(32),
      sessionExpiresAt: new Date(Date.now() + 60_000),
    };
    const redeemed = await redeemMagicAccessTokenAtomic(redemption);
    assert.ok(redeemed?.kind === "session");
    assert.equal(redeemed.userId, USER);
    assert.equal(redeemed.tenantId, TENANT);
    const session = await findExomemSessionByDigest(existingDigest);
    assert.equal(session?.id, existing.rows[0]!.id);
    assert.equal(session?.userId, USER);
    assert.equal(session?.tenantId, TENANT);
    assert.deepEqual(
      (await pool.query("SELECT * FROM users WHERE id = $1", [USER])).rows,
      sharedBefore.rows
    );
  });

  it("does not issue a link for an address changed while issuance waits", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "old@example.test"]);
    await pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status) VALUES ($1, $2, 'active')",
      [TENANT, USER]
    );
    const confirmation = await pool.connect();
    let issuance: ReturnType<typeof createMagicAccessToken> | undefined;
    try {
      await confirmation.query("BEGIN");
      await confirmation.query("SELECT id FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
      issuance = createMagicAccessToken({
        emailNormalized: "old@example.test",
        tokenDigest: randomBytes(32),
        browserChallengeDigest: randomBytes(32),
        expiresAt: new Date(Date.now() + 15 * 60_000),
        deliverySecretCiphertext: {
          version: 1,
          algorithm: "A256GCM",
          iv: "opaque-iv",
          ciphertext: "opaque-ciphertext",
          tag: "opaque-tag",
        },
      });
      await waitForBlockedQuery(pool, "exomem:create-magic-access-token");
      await confirmation.query("UPDATE exomem_users SET email = $1 WHERE id = $2", [
        "new@example.test",
        USER,
      ]);
      await confirmation.query(
        "UPDATE exomem_tenants SET magic_link_generation = magic_link_generation + 1 WHERE id = $1",
        [TENANT]
      );
      await confirmation.query("COMMIT");
      assert.equal(await issuance, null);
    } finally {
      await confirmation.query("ROLLBACK").catch(() => undefined);
      confirmation.release();
      await issuance?.catch(() => undefined);
    }
    const state = await pool.query(
      `SELECT tenant.magic_link_generation::text AS generation,
              (SELECT count(*)::int FROM exomem_access_tokens) AS tokens,
              (SELECT count(*)::int FROM exomem_access_delivery_outbox) AS deliveries
       FROM exomem_tenants AS tenant WHERE tenant.id = $1`,
      [TENANT]
    );
    assert.deepEqual(state.rows[0], { generation: "1", tokens: 0, deliveries: 0 });
  });

  for (const unavailable of ["expired", "revoked", "generation", "tenant", "pending"] as const) {
    it(`the right browser cannot redeem a sign-in token with ${unavailable} authority`, async () => {
      await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [
        USER,
        "owner@example.com",
      ]);
      await pool.query(
        `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
         VALUES ($1, $2, 'active', 'running')`,
        [TENANT, USER]
      );
      const tokenDigest = randomBytes(32);
      const challenge = randomBytes(32);
      await pool.query(
        `INSERT INTO exomem_access_tokens
         (purpose, token_digest, browser_challenge_digest, magic_link_generation, user_id, tenant_id, created_at, expires_at, delivery_state)
         VALUES ('magic_link', $1, $2, 0, $3, $4, now() - interval '16 minutes', now() + interval '15 minutes', 'sent')`,
        [tokenDigest, challenge, USER, TENANT]
      );
      if (unavailable === "expired")
        await pool.query(
          "UPDATE exomem_access_tokens SET expires_at = now() - interval '1 minute'"
        );
      if (unavailable === "revoked")
        await pool.query("UPDATE exomem_access_tokens SET revoked_at = now()");
      if (unavailable === "generation")
        await pool.query("UPDATE exomem_tenants SET magic_link_generation = 1");
      if (unavailable === "tenant") {
        const other = randomUUID();
        await pool.query(
          "INSERT INTO exomem_users (id, email) VALUES ($1, 'another@example.com')",
          [other]
        );
        await pool.query("UPDATE exomem_tenants SET owner_user_id = $1", [other]);
      }
      if (unavailable === "pending")
        await pool.query("UPDATE exomem_access_tokens SET delivery_state = 'pending'");
      assert.equal(
        await redeemMagicAccessTokenAtomic({
        recordBrowser: async () => undefined,
        ...secondStepDigests(),
          tokenDigest,
          browserChallengeDigest: challenge,
          sessionDigest: randomBytes(32),
          csrfDigest: randomBytes(32),
          sessionExpiresAt: new Date(Date.now() + 60_000),
        }),
        null
      );
      assert.equal(
        (await pool.query("SELECT count(*)::int AS count FROM exomem_sessions")).rows[0].count,
        0
      );
      assert.equal(
        (await pool.query("SELECT consumed_at FROM exomem_access_tokens")).rows[0].consumed_at,
        null
      );
    });
  }

  it("invalidates an older unconsumed sign-in token of the same browser when a newer request is queued", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [
      USER,
      "owner@example.com",
    ]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    const secret = {
      version: 1 as const,
      algorithm: "A256GCM" as const,
      iv: "opaque-iv",
      ciphertext: "opaque-ciphertext",
      tag: "opaque-tag",
    };
    const first = await createMagicAccessToken({
      emailNormalized: "owner@example.com",
      tokenDigest: Buffer.alloc(32, 0x61),
      browserChallengeDigest: Buffer.alloc(32, 0x62),
      startBrowserDigest: Buffer.alloc(32, 0x5e),
      expiresAt: new Date(Date.now() + 15 * 60_000),
      deliverySecretCiphertext: secret,
    });
    const second = await createMagicAccessToken({
      emailNormalized: "owner@example.com",
      tokenDigest: Buffer.alloc(32, 0x63),
      // The same browser asks again, with the new challenge each request mints: its earlier code
      // ends. Another browser's would not.
      browserChallengeDigest: Buffer.alloc(32, 0x64),
      startBrowserDigest: Buffer.alloc(32, 0x5e),
      expiresAt: new Date(Date.now() + 15 * 60_000),
      deliverySecretCiphertext: secret,
    });
    assert.ok(first);
    assert.ok(second);
    const tokens = await pool.query<{
      id: string;
      revoked_at: Date | null;
      delivery_state: string;
    }>(
      `SELECT id, revoked_at, delivery_state
       FROM exomem_access_tokens
       ORDER BY created_at, id`
    );
    assert.equal(tokens.rows.find((row) => row.id === first.tokenId)?.delivery_state, "failed");
    assert.ok(tokens.rows.find((row) => row.id === first.tokenId)?.revoked_at);
    assert.equal(tokens.rows.find((row) => row.id === second.tokenId)?.revoked_at, null);
    const firstOutbox = await pool.query<{ state: string; secret_ciphertext: unknown }>(
      "SELECT state, secret_ciphertext FROM exomem_access_delivery_outbox WHERE token_id = $1",
      [first.tokenId]
    );
    assert.deepEqual(firstOutbox.rows[0], { state: "failed", secret_ciphertext: null });
  });

  // Requests for one account take turns on the tenant row, so a race keeps exactly the newest
  // code of one browser, and leaves another browser's code alone.
  it("keeps only the newest code of one browser when its requests race, and another browser's code", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [
      USER,
      "owner@example.com",
    ]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    const secret = {
      version: 1 as const,
      algorithm: "A256GCM" as const,
      iv: "opaque-iv",
      ciphertext: "opaque-ciphertext",
      tag: "opaque-tag",
    };
    const sameBrowser = Buffer.alloc(32, 0x66);
    const otherBrowser = Buffer.alloc(32, 0x70);
    // Each request mints its own challenge; the browser key names the browser.
    const candidates = [
      { tokenDigest: Buffer.alloc(32, 0x65), browserChallengeDigest: Buffer.alloc(32, 0x5a) },
      { tokenDigest: Buffer.alloc(32, 0x67), browserChallengeDigest: Buffer.alloc(32, 0x5b) },
      { tokenDigest: Buffer.alloc(32, 0x71), browserChallengeDigest: Buffer.alloc(32, 0x5c) },
    ];
    const browsers = [sameBrowser, sameBrowser, otherBrowser];
    const created = await Promise.all(
      candidates.map((candidate, index) =>
        createMagicAccessToken({
          emailNormalized: "owner@example.com",
          ...candidate,
          startBrowserDigest: browsers[index],
          expiresAt: new Date(Date.now() + 15 * 60_000),
          deliverySecretCiphertext: secret,
        })
      )
    );
    assert.equal(created.filter(Boolean).length, 3);

    const live = await pool.query<{ start_browser_digest: Buffer; n: number }>(
      `SELECT start_browser_digest, count(*)::int AS n FROM exomem_access_tokens
       WHERE purpose = 'magic_link' AND revoked_at IS NULL
       GROUP BY start_browser_digest`
    );
    assert.deepEqual(
      live.rows
        .map((row) => [Buffer.from(row.start_browser_digest).equals(sameBrowser), row.n])
        .sort(),
      [
        [false, 1],
        [true, 1],
      ]
    );

    // Delivery state is not the authority: a replaced row marked sent still redeems nothing.
    await pool.query(
      "UPDATE exomem_access_tokens SET delivery_state = 'sent', delivered_at = now()"
    );
    const outcomes = [];
    for (const candidate of candidates.slice(0, 2)) {
      outcomes.push(
        await redeemMagicAccessTokenAtomic({
        recordBrowser: async () => undefined,
        ...secondStepDigests(),
          ...candidate,
          sessionDigest: Buffer.alloc(32, 0x69 + outcomes.length),
          csrfDigest: Buffer.alloc(32, 0x6b + outcomes.length),
          sessionExpiresAt: new Date(Date.now() + 60_000),
        })
      );
    }
    assert.equal(outcomes.filter(Boolean).length, 1);
  });

  it("fences and gates a confirmed deletion on the tenant row before any cell is bound", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    const digest = Buffer.alloc(32, 0x71);
    assert.ok(
      await createDeletionConfirmationToken({
        userId: USER,
        tenantId: TENANT,
        tokenDigest: digest,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      })
    );
    const consumed = await consumeDeletionConfirmationAtomic({
      userId: USER,
      tenantId: TENANT,
      tokenDigest: digest,
    });
    assert.equal(consumed, true);
    const tenant = await pool.query<{
      status: string;
      desired_state: string;
      fence_generation: string;
    }>("SELECT status, desired_state, fence_generation::text FROM exomem_tenants WHERE id = $1", [
      TENANT,
    ]);
    assert.deepEqual(tenant.rows[0], {
      status: "deletion_pending",
      desired_state: "deleted",
      fence_generation: "2",
    });
  });

  // The event is signed by Paddle, but its product, user and tenant ids are text that a checkout
  // carries. Only the transaction recorded for this tenant proves that this tenant paid.
  it("gives no access for an event that names another purchase or another owner", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_entitlements (
         tenant_id, source, source_state, effective_state,
         capabilities, resource_limits, provider_environment, provider_transaction_ref
       ) VALUES ($1, 'paddle', 'awaiting_checkout', 'suspended', '[]', '{}', 'sandbox', $2)`,
      [TENANT, "txn_own"]
    );
    const store = createSqlExomemPaddleEventStore(taggedSql(pool) as ExomemPaddleSql);
    const otherPurchase = paidActivationApplication({
      eventId: "evt_other_purchase",
      transactionId: "txn_other",
    });
    const ownPurchase = paidActivationApplication({
      eventId: "evt_other_owner",
      transactionId: "txn_own",
    });
    const otherOwner = {
      ...ownPurchase,
      correlation: { ...ownPurchase.correlation, userId: randomUUID() },
    };

    for (const event of [otherPurchase, otherOwner]) {
      assert.deepEqual(await store.applyVerifiedEventAndMarkProcessedAtomically(event), {
        outcome: "ignored",
      });
    }
    const entitlement = await pool.query(
      `SELECT source_state, effective_state, capabilities, provider_subscription_ref
         FROM exomem_entitlements WHERE tenant_id = $1`,
      [TENANT]
    );
    assert.deepEqual(entitlement.rows, [
      {
        source_state: "awaiting_checkout",
        effective_state: "suspended",
        capabilities: [],
        provider_subscription_ref: null,
      },
    ]);
  });

  it("deletes nothing for an expired link or for another signed-in person", async () => {
    const stranger = { userId: randomUUID(), tenantId: randomUUID() };
    const owner = { userId: USER, tenantId: TENANT };
    for (const [index, person] of [owner, stranger].entries()) {
      await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [
        person.userId,
        `person-${index}@example.com`,
      ]);
      await pool.query(
        `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
         VALUES ($1, $2, 'active', 'running')`,
        [person.tenantId, person.userId]
      );
    }
    const tokenDigest = randomBytes(32);
    assert.ok(
      await createDeletionConfirmationToken({
        ...owner,
        tokenDigest,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      })
    );

    assert.equal(await consumeDeletionConfirmationAtomic({ ...stranger, tokenDigest }), false);
    await pool.query(
      `UPDATE exomem_access_tokens
          SET created_at = now() - interval '1 hour', expires_at = now() - interval '1 second'
        WHERE token_digest = $1`,
      [tokenDigest]
    );
    assert.equal(await consumeDeletionConfirmationAtomic({ ...owner, tokenDigest }), false);

    const tenants = await pool.query("SELECT DISTINCT status, desired_state FROM exomem_tenants");
    assert.deepEqual(tenants.rows, [{ status: "active", desired_state: "running" }]);
  });

  it("ends a session on sign-out or expiry and leaves the person's other device signed in", async () => {
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, "owner@example.com"]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
    const signIn = async (createdAgo: string, endsIn: string) => {
      const digest = randomBytes(32);
      await pool.query(
        `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, created_at, expires_at)
         VALUES ($1, $2, $3, $4, now() - $5::interval, now() + $6::interval)`,
        [USER, TENANT, digest, randomBytes(32), createdAgo, endsIn]
      );
      return digest;
    };
    const signedOut = await signIn("1 minute", "1 hour");
    const otherDevice = await signIn("1 minute", "1 hour");
    const expired = await signIn("1 hour", "-1 second");

    const session = await findExomemSessionByDigest(signedOut);
    assert.ok(session);
    await revokeExomemSession(session.id);

    assert.equal(await findExomemSessionByDigest(signedOut), null);
    assert.equal(await findExomemSessionByDigest(expired), null);
    assert.ok(await findExomemSessionByDigest(otherDevice));
  });
});
