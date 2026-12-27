/**
 * Real-Postgres coverage for how provider events change the one subscription
 * row a person has (contract §10), and for refresh-token rotation (§5).
 *
 * Both are decided inside a SQL statement, so they run against SQL: the
 * migrations are applied into an isolated schema and `db.ts` is pointed at it
 * through the `__setHostedBackupSqlForTests` seam. Events enter through
 * `applyPaddleEvent`, as they do from the webhook.
 *
 * Skipped when `EXOMEM_TEST_DATABASE_URL` is unset, matching the other
 * `*.integration.test.ts` suites in this repo.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { Pool } from "pg";
import {
  __setHostedBackupSqlForTests,
  expireCancelledSubscriptions,
  getSubscriptionStatus,
  type HostedBackupSql,
} from "../db";
import { issueFreshChain, rotateRefreshToken } from "../refresh";
import { applyPaddleEvent, type ApplyResult } from "../subscriptions";
import { ensureExomemPostgresTestExtensions } from "../../exomem-hosted/__tests__/postgres-test-extensions";

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const SCHEMA = "hosted_backup_subscription_events";
const MIGRATIONS = [
  "0001_users.sql",
  "0003_refresh_tokens.sql",
  "0005_backups.sql",
  "0006_backup_versions.sql",
  "0007_backup_chunks.sql",
  "0008_subscriptions.sql",
  "0012_subscriptions_plan.sql",
  "0013_subscriptions_status_paused.sql",
  "0016_gc_and_rate_limits.sql",
  "0024_subscription_scheduled_cancellation.sql",
  "0040_backup_version_commit.sql",
];

const DAY_MS = 24 * 60 * 60 * 1000;

let pool: Pool | undefined;

function taggedSql(client: Pool): HostedBackupSql {
  return async (strings, ...values) => {
    let text = strings[0];
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1]}`;
    }
    const result = await client.query(text, values);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount ?? 0 };
  };
}

/** A fixed instant `days` after the start of the invented timeline. */
function day(days: number): string {
  return new Date(Date.UTC(2026, 0, 1) + days * DAY_MS).toISOString();
}

type Sub = { id: string; customerId: string; createdAt: string };

type Person = { userId: string; old: Sub; next: Sub };

/** A person whose `old` subscription began on day 1 and `next` one on day 20. */
async function person(): Promise<Person> {
  const tag = randomUUID();
  const { rows } = await pool!.query<{ id: string }>(
    "INSERT INTO users (email) VALUES ($1) RETURNING id",
    [`${tag}@example.com`]
  );
  return {
    userId: rows[0].id,
    old: { id: `sub_old_${tag}`, customerId: `ctm_${tag}`, createdAt: day(1) },
    next: { id: `sub_next_${tag}`, customerId: `ctm_${tag}`, createdAt: day(20) },
  };
}

type Delivery = {
  sub: Sub;
  type: string;
  at: string;
  status?: string;
  endsAt?: string;
  eventId?: string;
};

function deliver(userId: string, d: Delivery): Promise<ApplyResult> {
  return applyPaddleEvent({
    event_id: d.eventId ?? `evt_${randomUUID()}`,
    event_type: `subscription.${d.type}`,
    occurred_at: d.at,
    data: {
      id: d.sub.id,
      customer_id: d.sub.customerId,
      created_at: d.sub.createdAt,
      status: d.status,
      custom_data: { user_id: userId },
      scheduled_change: d.endsAt ? { action: "cancel", effective_at: d.endsAt } : null,
      items: [{ price: { id: "pri_example" } }],
    },
  });
}

type StoredRow = {
  paddle_subscription_id: string;
  paddle_customer_id: string;
  status: string;
  grace_started_at: Date | null;
  scheduled_cancel_at: Date | null;
  provider_event_id: string;
  updated_at: Date;
};

async function stored(userId: string): Promise<StoredRow> {
  const { rows } = await pool!.query<StoredRow>("SELECT * FROM subscriptions WHERE user_id = $1", [
    userId,
  ]);
  return rows[0];
}

async function assertHolds(userId: string, sub: Sub, status: string, message?: string) {
  const row = await stored(userId);
  assert.deepEqual(
    { sub: row.paddle_subscription_id, status: row.status },
    { sub: sub.id, status },
    message
  );
}

function permutations<T>(items: T[]): T[][] {
  if (items.length < 2) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ])
  );
}

async function openSchema(): Promise<void> {
  await ensureExomemPostgresTestExtensions(DATABASE_URL!);
  const admin = new Pool({ connectionString: DATABASE_URL });
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  } finally {
    await admin.end();
  }
  const url = new URL(DATABASE_URL!);
  url.searchParams.set("options", `-c search_path=${SCHEMA},public`);
  pool = new Pool({ connectionString: url.toString(), max: 5 });
  for (const file of MIGRATIONS) {
    await pool.query(readFileSync(resolve(process.cwd(), "migrations", file), "utf8"));
  }
  __setHostedBackupSqlForTests(taggedSql(pool));
}

async function closeSchema(): Promise<void> {
  __setHostedBackupSqlForTests(null);
  await pool?.end();
  const admin = new Pool({ connectionString: DATABASE_URL });
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  } finally {
    await admin.end();
  }
}

describe("hosted-backup provider events (Postgres)", { skip: !DATABASE_URL }, () => {
  before(openSchema);
  after(closeSchema);

  describe("which subscription holds the row", () => {
    it("keeps the running subscription when another one ends, pauses or is unpaid", async () => {
      for (const ending of [
        { type: "canceled" },
        { type: "paused" },
        { type: "past_due" },
        { type: "updated", status: "canceled" },
        { type: "updated", status: "paused" },
        { type: "updated", status: "past_due" },
      ]) {
        const { userId, old, next } = await person();
        await deliver(userId, { sub: old, type: "created", at: day(1) });
        await deliver(userId, { sub: next, type: "created", at: day(20) });
        const result = await deliver(userId, { sub: old, at: day(30), ...ending });

        const label = `${ending.type} ${ending.status ?? ""}`;
        assert.equal(result.kind, "ignored", label);
        await assertHolds(userId, next, "active", label);
        assert.equal(await getSubscriptionStatus(userId), "active", label);
      }
    });

    it("keeps a paused or unpaid subscription when another one ends", async () => {
      for (const [type, status] of [
        ["paused", "paused"],
        ["past_due", "grace"],
      ]) {
        const { userId, old, next } = await person();
        await deliver(userId, { sub: next, type: "created", at: day(20) });
        await deliver(userId, { sub: next, type, at: day(25) });
        await deliver(userId, { sub: old, type: "canceled", at: day(30) });
        await assertHolds(userId, next, status);
      }
    });

    it("ends on the paid subscription in every order the deliveries can arrive", async () => {
      // Bought a second plan on day 20, set the first to end, and it ended.
      const orders = permutations(["old begins", "next begins", "old set to end", "old ends"]);
      for (const order of orders) {
        const { userId, old, next } = await person();
        const deliveries: Record<string, Delivery> = {
          "old begins": { sub: old, type: "created", at: day(1) },
          "next begins": { sub: next, type: "created", at: day(20) },
          "old set to end": {
            sub: old,
            type: "updated",
            status: "active",
            at: day(21),
            endsAt: day(31),
          },
          "old ends": { sub: old, type: "canceled", at: day(31) },
        };
        for (const name of order) await deliver(userId, deliveries[name]);
        await assertHolds(userId, next, "active", order.join(" → "));
      }
    });

    it("does not give the row back to an older subscription that is still running", async () => {
      const { userId, old, next } = await person();
      await deliver(userId, { sub: old, type: "created", at: day(1) });
      await deliver(userId, { sub: next, type: "created", at: day(20) });

      for (const type of ["updated", "resumed", "activated"]) {
        await deliver(userId, { sub: old, type, status: "active", at: day(31) });
        await assertHolds(userId, next, "active", type);
      }

      // Now the newer one is set to end while the older one runs on.
      await deliver(userId, {
        sub: next,
        type: "updated",
        status: "active",
        at: day(40),
        endsAt: day(50),
      });
      await deliver(userId, { sub: old, type: "updated", status: "active", at: day(41) });
      await assertHolds(userId, old, "active");
      await deliver(userId, { sub: next, type: "canceled", at: day(50) });
      await assertHolds(userId, old, "active");
    });

    it("gives the row to a subscription with access when the stored one has none", async () => {
      for (const [type, status] of [
        ["canceled", "cancelled"],
        ["paused", "paused"],
        ["past_due", "grace"],
      ]) {
        const { userId, old, next } = await person();
        next.customerId = `${next.customerId}_second`;
        await deliver(userId, { sub: old, type: "created", at: day(1) });
        await deliver(userId, { sub: old, type, at: day(21) });
        await assertHolds(userId, old, status);

        // Began on day 20 and arrived late: event times order one
        // subscription's events, they do not rank two subscriptions.
        await deliver(userId, { sub: next, type: "created", at: day(20) });
        await assertHolds(userId, next, "active", type);
        assert.equal((await stored(userId)).paddle_customer_id, next.customerId);
      }
    });

    it("still applies the stored subscription's own events, newest first", async () => {
      const { userId, next } = await person();
      await deliver(userId, { sub: next, type: "created", at: day(20) });
      const cancel: Delivery = {
        sub: next,
        type: "canceled",
        at: day(30),
        eventId: `evt_${randomUUID()}`,
      };
      assert.equal((await deliver(userId, cancel)).kind, "applied");
      await assertHolds(userId, next, "cancelled");

      const before = await stored(userId);
      assert.equal((await deliver(userId, cancel)).kind, "applied", "a retry is not refused");
      await deliver(userId, { sub: next, type: "updated", status: "active", at: day(29) });
      assert.deepEqual(await stored(userId), before, "a retry and an older event change nothing");
    });

    it("decides on the row as the other delivery left it", { timeout: 20_000 }, async () => {
      const { userId, old, next } = await person();
      await deliver(userId, { sub: old, type: "created", at: day(1) });

      const other = await pool!.connect();
      try {
        await other.query("BEGIN");
        await other.query(
          `UPDATE subscriptions
           SET paddle_subscription_id = $2, status = 'active',
               provider_event_occurred_at = $3, provider_event_id = 'evt_next'
           WHERE user_id = $1`,
          [userId, next.id, day(20)]
        );
        const ending = deliver(userId, { sub: old, type: "canceled", at: day(30) });
        for (;;) {
          // On another connection: a transaction keeps its first look at the activity.
          const { rows } = await pool!.query<{ waiting: number }>(
            `SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO subscriptions%'`
          );
          if (rows[0].waiting > 0) break;
          await new Promise((done) => setTimeout(done, 10));
        }
        await other.query("COMMIT");
        await ending;
      } finally {
        other.release();
      }
      await assertHolds(userId, next, "active");
    });
  });

  describe("when the grace period begins", () => {
    /** Moves the stored start back, as if the period had begun that long ago. */
    async function backdateGrace(userId: string, days: number): Promise<Date> {
      const { rows } = await pool!.query<{ grace_started_at: Date }>(
        `UPDATE subscriptions SET grace_started_at = now() - make_interval(days => $2)
         WHERE user_id = $1 RETURNING grace_started_at`,
        [userId, days]
      );
      return rows[0].grace_started_at;
    }

    it("keeps the first date until a payment succeeds, then starts a new one", async () => {
      const { userId, old } = await person();
      await deliver(userId, { sub: old, type: "created", at: day(1) });
      await deliver(userId, { sub: old, type: "past_due", at: day(31) });
      const first = await backdateGrace(userId, 10);

      await deliver(userId, { sub: old, type: "past_due", at: day(34) });
      await deliver(userId, { sub: old, type: "updated", status: "past_due", at: day(37) });
      assert.deepEqual((await stored(userId)).grace_started_at, first);

      await deliver(userId, { sub: old, type: "updated", status: "active", at: day(38) });
      assert.equal((await stored(userId)).grace_started_at, null);

      await deliver(userId, { sub: old, type: "past_due", at: day(61) });
      const second = (await stored(userId)).grace_started_at!;
      assert.ok(Date.now() - second.getTime() < DAY_MS, "a later period has its own date");
    });

    it("does not begin again after the period ran out without a payment", async () => {
      const { userId, old } = await person();
      await deliver(userId, { sub: old, type: "created", at: day(1) });
      await deliver(userId, { sub: old, type: "past_due", at: day(31) });
      const first = await backdateGrace(userId, 31);
      assert.equal((await expireCancelledSubscriptions({ limit: 25 })).graceExpired, 1);

      await deliver(userId, { sub: old, type: "past_due", at: day(62) });
      assert.deepEqual((await stored(userId)).grace_started_at, first);
      assert.equal(await getSubscriptionStatus(userId), "cancelled");
    });
  });
});

describe("hosted-backup refresh rotation (Postgres)", { skip: !DATABASE_URL }, () => {
  before(openSchema);
  after(closeSchema);
  afterEach(() => __setHostedBackupSqlForTests(taggedSql(pool!)));

  it("treats the second of two overlapping uses of one token as reuse", async () => {
    const { userId } = await person();
    const issued = await issueFreshChain(userId);
    const otherDevice = await issueFreshChain(userId);

    // Both requests read the token as unused before either one spends it.
    const real = taggedSql(pool!);
    let reads = 0;
    let bothRead!: () => void;
    const barrier = new Promise<void>((done) => (bothRead = done));
    __setHostedBackupSqlForTests(async (strings, ...values) => {
      const result = await real(strings, ...values);
      if (strings.join("").includes("WHERE token_hash =")) {
        reads += 1;
        if (reads === 2) bothRead();
        await barrier;
      }
      return result;
    });
    const uses = await Promise.allSettled([
      rotateRefreshToken(issued.token),
      rotateRefreshToken(issued.token),
    ]);

    const refused = uses.filter((use) => use.status === "rejected");
    assert.equal(refused.length, 1, "exactly one use gets a new token");
    assert.equal((refused[0].reason as { code?: string }).code, "REFRESH_REUSE_DETECTED");

    const { rows } = await pool!.query<{ chain_id: string; live: number }>(
      `SELECT chain_id, count(*) FILTER (WHERE revoked_at IS NULL)::int AS live
       FROM refresh_tokens WHERE user_id = $1 GROUP BY chain_id`,
      [userId]
    );
    const live = new Map(rows.map((row) => [row.chain_id, row.live]));
    assert.equal(live.get(issued.row.chain_id), 0, "the token already handed out is revoked too");
    assert.equal(live.get(otherDevice.row.chain_id), 1, "another sign-in is left alone");
  });
});
