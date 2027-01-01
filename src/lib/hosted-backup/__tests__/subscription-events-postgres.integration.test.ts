/**
 * Real-Postgres coverage for the subscription records, the one row a person's
 * records are derived into, the deletion that hangs off that row (contract
 * §10), the lock that refresh-token changes share with them (§5), and what a
 * recovery leaves to whoever signed in before it (§6).
 *
 * All of it is decided inside SQL and by its locks, so it runs against SQL: the
 * migrations are applied into an isolated schema and `db.ts` is pointed at it,
 * single statements through the `__setHostedBackupSqlForTests` seam and
 * transactions through `DATABASE_URL`. Events enter through `applyPaddleEvent`,
 * as they do from the webhook. Paddle is a function in this file.
 *
 * Skipped when `EXOMEM_TEST_DATABASE_URL` is unset, matching the other
 * `*.integration.test.ts` suites in this repo.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import * as ed from "@noble/ed25519";
import type { NextRequest } from "next/server";
import { Pool } from "pg";
import { __resetPgSqlPoolForTests } from "../../db/pg-sql";
import {
  __setHostedBackupSqlForTests,
  claimSubscriptionOnboardingDelivery,
  deleteUserCascade,
  expireCancelledSubscriptions,
  getPaddleIdentities,
  getSubscriptionStatus,
  insertAuthCredentials,
  recoverFinalizeAtomic,
  type HostedBackupSql,
} from "../db";
import { deleteAccount } from "../account-deletion";
import { requireAuth } from "../auth-middleware";
import { mintBrowserSession, redeemBrowserSession } from "../browser-session";
import { __setKeysProvider, mintRecoveryToken } from "../jwt";
import { hashServerSecret } from "../kdf";
import { issueFreshChain, revokeRefreshTokenByValue, rotateRefreshToken } from "../refresh";
import {
  applyPaddleEvent,
  findRunningSubscriptions,
  type EmailResolver,
  type PaddleSubscriptionEvent,
} from "../subscriptions";
import { DELETE as accountDelete } from "../../../app/api/account/route";
import { POST as accountPageOpen } from "../../../app/api/auth/browser-session/route";
import { POST as login } from "../../../app/api/auth/login/route";
import { POST as recoverFinalize } from "../../../app/api/auth/recover/finalize/route";
import { POST as refresh } from "../../../app/api/auth/refresh/route";
import { DELETE as backupDelete } from "../../../app/api/backups/[backupId]/route";
import { ensureExomemPostgresTestExtensions } from "../../exomem-hosted/__tests__/postgres-test-extensions";

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const SCHEMA = "hosted_backup_subscription_events";
const MIGRATIONS = [
  "0001_users.sql",
  "0002_auth_credentials.sql",
  "0003_refresh_tokens.sql",
  "0005_backups.sql",
  "0006_backup_versions.sql",
  "0007_backup_chunks.sql",
  "0008_subscriptions.sql",
  "0009_paddle_webhook_events.sql",
  "0010_audit_log_account_deletions.sql",
  "0011_recovery_tokens_used.sql",
  "0012_subscriptions_plan.sql",
  "0013_subscriptions_status_paused.sql",
  "0014_claim_tokens.sql",
  "0015_account_sessions.sql",
  "0016_gc_and_rate_limits.sql",
  "0023_hosted_backup_onboarding_delivery.sql",
  "0024_subscription_scheduled_cancellation.sql",
  "0040_backup_version_commit.sql",
  "0128_auth_credentials_recovery_generation.sql",
];
const RECORDS_MIGRATION = "0126_paddle_subscriptions.sql";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const PRICE = "pri_example";
const SIBLING_PRODUCT = "pro_sibling_example";
const TEST_ENV = {
  PADDLE_PRICE_ID_HOSTED_BACKUP: PRICE,
  EXOMEM_PADDLE_PRODUCT_ID: SIBLING_PRODUCT,
};

let pool: Pool | undefined;
const originalEnv: Record<string, string | undefined> = {};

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

const migration = (file: string) =>
  readFileSync(resolve(process.cwd(), "migrations", file), "utf8");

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
  for (const file of MIGRATIONS) await pool.query(migration(file));
  // While a test holds lock 77, whoever writes a person's row or a rotated token
  // waits here: it has read what it goes by and has not yet written.
  await pool.query(`
    CREATE FUNCTION wait_at_gate() RETURNS trigger AS $$ BEGIN
      PERFORM pg_advisory_xact_lock_shared(77);
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    CREATE TRIGGER gate BEFORE INSERT ON subscriptions
      FOR EACH ROW EXECUTE FUNCTION wait_at_gate();
    CREATE TRIGGER gate BEFORE INSERT ON refresh_tokens
      FOR EACH ROW WHEN (NEW.parent_id IS NOT NULL) EXECUTE FUNCTION wait_at_gate();
  `);
  for (const [name, value] of Object.entries({ ...TEST_ENV, DATABASE_URL: url.toString() })) {
    originalEnv[name] = process.env[name];
    process.env[name] = value;
  }
  await __resetPgSqlPoolForTests();
  __setHostedBackupSqlForTests(taggedSql(pool));
}

async function closeSchema(): Promise<void> {
  __setHostedBackupSqlForTests(null);
  await __resetPgSqlPoolForTests();
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await pool?.end();
  const admin = new Pool({ connectionString: DATABASE_URL });
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  } finally {
    await admin.end();
  }
}

const daysAgo = (days: number) => new Date(NOW - days * DAY_MS);

type Person = { userId: string; tag: string };

async function person(): Promise<Person> {
  const tag = randomUUID();
  const { rows } = await pool!.query<{ id: string }>(
    "INSERT INTO users (email) VALUES ($1) RETURNING id",
    [`${tag}@example.com`]
  );
  return { userId: rows[0].id, tag };
}

/** One provider event: subscription `A`, `B` or `C` of a person, `at` days ago. */
type Event = {
  sub: "A" | "B" | "C";
  type: string;
  at: number;
  status?: string;
  endsAt?: number;
  id?: string;
  /** Bought on the public page: Paddle does not say for which account. */
  noUserId?: boolean;
  /** Paid under the provider customer of this person. */
  customerOf?: Person;
};

const subId = (p: Person, sub: string) => `sub_${sub}_${p.tag}`;

const providerEvent = (p: Person, event: Event): PaddleSubscriptionEvent => ({
  event_id: event.id ?? `evt_${randomUUID()}`,
  event_type: `subscription.${event.type}`,
  occurred_at: daysAgo(event.at).toISOString(),
  data: {
    id: subId(p, event.sub),
    customer_id: `ctm_${(event.customerOf ?? p).tag}`,
    status: event.status,
    custom_data: event.noUserId ? null : { user_id: p.userId },
    scheduled_change:
      event.endsAt === undefined
        ? null
        : { action: "cancel", effective_at: daysAgo(event.endsAt).toISOString() },
    items: [{ price: { id: PRICE } }],
  },
});

async function deliver(p: Person, ...events: Event[]): Promise<void> {
  for (const event of events) {
    const result = await applyPaddleEvent(providerEvent(p, event));
    assert.equal(result.kind, "applied");
  }
}

/** A person's row as code from before the records wrote it: subscription `A`, no record. */
async function rowWithoutRecord(p: Person, status: string, at: number, customerOf = p) {
  await pool!.query(
    `INSERT INTO subscriptions (
       user_id, paddle_subscription_id, paddle_customer_id, status, grace_started_at,
       cancel_started_at, provider_event_occurred_at, provider_event_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'evt_1')`,
    [
      p.userId,
      subId(p, "A"),
      `ctm_${customerOf.tag}`,
      status,
      status === "grace" ? daysAgo(at) : null,
      status === "cancelled" ? daysAgo(at) : null,
      daysAgo(at),
    ]
  );
}

type StoredRow = {
  paddle_subscription_id: string;
  status: string;
  grace_started_at: Date | null;
  cancel_started_at: Date | null;
};

async function stored(p: Person): Promise<StoredRow> {
  const { rows } = await pool!.query<StoredRow>(
    `SELECT paddle_subscription_id, status, grace_started_at, cancel_started_at
     FROM subscriptions WHERE user_id = $1`,
    [p.userId]
  );
  return rows[0];
}

/** Names the holder and dates as the case wrote them. */
async function standing(p: Person) {
  const row = await stored(p);
  const day = (date: Date | null) =>
    date && Math.round((NOW - date.getTime()) / (DAY_MS / 10)) / 10;
  return {
    sub: row.paddle_subscription_id.split("_")[1],
    status: await getSubscriptionStatus(p.userId),
    grace: day(row.grace_started_at),
    ended: day(row.cancel_started_at),
  };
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

async function addBackup(p: Person): Promise<string> {
  const { rows } = await pool!.query<{ id: string }>(
    "INSERT INTO backups (user_id, name) VALUES ($1, 'example') RETURNING id",
    [p.userId]
  );
  return rows[0].id;
}

async function count(text: string, ...values: unknown[]): Promise<number> {
  const { rows } = await pool!.query<{ n: number }>(`SELECT count(*)::int AS n ${text}`, values);
  return rows[0].n;
}

const backupsOf = (p: Person) => count("FROM backups WHERE user_id = $1", p.userId);

/** Waits, on a connection of its own, until `n` statements of this suite wait for a lock. */
async function untilWaiting(n: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (
    (await count(
      `FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`
    )) < n
  ) {
    assert.ok(Date.now() < deadline, `${n} statements should be waiting`);
    await new Promise((done) => setTimeout(done, 5));
  }
}

/**
 * Starts the steps one after the other while the gate is shut, each when the
 * one before it waits, then opens it. Returns "ok" or the error code of each.
 */
async function overlapping(...steps: Array<() => Promise<unknown>>) {
  const gate = await pool!.connect();
  try {
    await gate.query("SELECT pg_advisory_lock(77)");
    const running: Array<Promise<unknown>> = [];
    for (const step of steps) {
      running.push(step());
      await untilWaiting(running.length);
    }
    await gate.query("SELECT pg_advisory_unlock(77)");
    return (await Promise.allSettled(running)).map(code);
  } finally {
    await gate.query("SELECT pg_advisory_unlock_all()");
    gate.release();
  }
}

const code = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : (result.reason as { code?: string }).code;

describe("hosted-backup subscription records (Postgres)", { skip: !DATABASE_URL }, () => {
  before(async () => {
    await openSchema();
    await pool!.query(migration(RECORDS_MIGRATION));
  });
  after(closeSchema);

  const renewal = { type: "updated", status: "active" };

  // [name, deliveries in the order they arrive, the row afterwards]
  const SEQUENCES: Array<[string, Event[], Awaited<ReturnType<typeof standing>>]> = [
    [
      "a second subscription bought and ended while the first one runs",
      [
        { sub: "A", type: "created", at: 90 },
        { sub: "B", type: "created", at: 60 },
        { sub: "B", type: "canceled", at: 40 },
      ],
      { sub: "A", status: "active", grace: null, ended: null },
    ],
    [
      "the same, with news of the first one before the second one ends",
      [
        { sub: "A", type: "created", at: 90 },
        { sub: "B", type: "created", at: 60 },
        { sub: "A", ...renewal, at: 50 },
        { sub: "B", type: "canceled", at: 40 },
      ],
      { sub: "A", status: "active", grace: null, ended: null },
    ],
    [
      "a late first event of a subscription that has ended, then the other one ends",
      [
        { sub: "A", type: "created", at: 20 },
        { sub: "B", type: "canceled", at: 9 },
        { sub: "B", type: "created", at: 10 },
        { sub: "A", type: "canceled", at: 5 },
      ],
      { sub: "A", status: "cancelled", grace: null, ended: 5 },
    ],
    [
      "a late event from before the end, after both have ended",
      [
        { sub: "A", type: "created", at: 40 },
        { sub: "B", type: "created", at: 20 },
        { sub: "A", type: "canceled", at: 9 },
        { sub: "B", type: "canceled", at: 8 },
        { sub: "A", ...renewal, at: 10 },
      ],
      { sub: "B", status: "cancelled", grace: null, ended: 8 },
    ],
    [
      "the same, while the other one is set to end",
      [
        { sub: "A", type: "created", at: 40 },
        { sub: "B", type: "created", at: 20 },
        { sub: "B", ...renewal, at: 19, endsAt: 2 },
        { sub: "A", type: "canceled", at: 9 },
        { sub: "A", ...renewal, at: 10 },
        { sub: "B", type: "canceled", at: 2 },
      ],
      { sub: "B", status: "cancelled", grace: null, ended: 2 },
    ],
    [
      "one event applied again after an unfinished delivery, when both have ended",
      [
        { sub: "A", type: "created", at: 40, id: "evt_first" },
        { sub: "A", type: "canceled", at: 30 },
        { sub: "B", type: "created", at: 20 },
        { sub: "B", type: "canceled", at: 10 },
        { sub: "A", type: "created", at: 40, id: "evt_first" },
      ],
      { sub: "B", status: "cancelled", grace: null, ended: 10 },
    ],
    [
      "the newer end counts when the older one arrives last",
      [
        { sub: "A", type: "created", at: 90 },
        { sub: "B", type: "created", at: 60 },
        { sub: "B", type: "canceled", at: 5 },
        { sub: "A", type: "updated", status: "canceled", at: 29 },
      ],
      { sub: "B", status: "cancelled", grace: null, ended: 5 },
    ],
    [
      "an end that arrives long after it happened",
      [
        { sub: "A", type: "created", at: 90 },
        { sub: "A", type: "updated", status: "canceled", at: 45 },
      ],
      { sub: "A", status: "none", grace: null, ended: 45 },
    ],
    [
      "missed payments keep the first date",
      [
        { sub: "A", type: "created", at: 60 },
        { sub: "A", type: "past_due", at: 25 },
        { sub: "A", type: "past_due", at: 20 },
        { sub: "A", type: "updated", status: "past_due", at: 3 },
      ],
      { sub: "A", status: "grace", grace: 25, ended: null },
    ],
    [
      "a payment ends the period and the next missed one starts its own",
      [
        { sub: "A", type: "past_due", at: 50 },
        { sub: "A", ...renewal, at: 48 },
        { sub: "A", type: "past_due", at: 20 },
      ],
      { sub: "A", status: "grace", grace: 20, ended: null },
    ],
    [
      "a payment that arrives after the next missed one",
      [
        { sub: "A", type: "created", at: 60 },
        { sub: "A", type: "past_due", at: 32 },
        { sub: "A", type: "past_due", at: 2 },
        { sub: "A", ...renewal, at: 4 },
      ],
      { sub: "A", status: "grace", grace: 2, ended: null },
    ],
    [
      "a missed payment that arrives after the payment that settled it",
      [
        { sub: "A", ...renewal, at: 20 },
        { sub: "A", type: "past_due", at: 2 },
        { sub: "A", type: "past_due", at: 32 },
      ],
      { sub: "A", status: "grace", grace: 2, ended: null },
    ],
    [
      "grace that ran out does not begin again without a payment",
      [
        { sub: "A", type: "created", at: 90 },
        { sub: "A", type: "past_due", at: 35 },
        { sub: "A", type: "past_due", at: 1 },
      ],
      { sub: "A", status: "cancelled", grace: 35, ended: 5 },
    ],
    [
      "two unpaid subscriptions do not take turns",
      [
        { sub: "A", type: "past_due", at: 45 },
        { sub: "B", type: "past_due", at: 40 },
        { sub: "A", type: "past_due", at: 12 },
        { sub: "B", type: "past_due", at: 11 },
        { sub: "A", type: "past_due", at: 1 },
      ],
      { sub: "B", status: "cancelled", grace: 40, ended: 10 },
    ],
    [
      "grace that still runs comes before a pause",
      [
        { sub: "A", type: "paused", at: 5 },
        { sub: "B", type: "past_due", at: 10 },
      ],
      { sub: "B", status: "grace", grace: 10, ended: null },
    ],
    [
      "a pause comes before grace that ran out",
      [
        { sub: "A", type: "past_due", at: 35 },
        { sub: "B", type: "paused", at: 40 },
      ],
      { sub: "B", status: "paused", grace: null, ended: null },
    ],
    [
      "of two that run, the one not set to end",
      [
        { sub: "A", ...renewal, at: 9 },
        { sub: "B", ...renewal, at: 5, endsAt: -20 },
      ],
      { sub: "A", status: "active", grace: null, ended: null },
    ],
  ];
  for (const [name, events, expected] of SEQUENCES) {
    it(name, async () => {
      const p = await person();
      await deliver(p, ...events);
      assert.deepEqual(await standing(p), expected);
    });
  }

  it("ends an upgrade on the paid subscription in every order of arrival", async () => {
    const events: Event[] = [
      { sub: "A", type: "created", at: 60 },
      { sub: "B", type: "created", at: 30 },
      { sub: "A", ...renewal, at: 29, endsAt: 10 },
      { sub: "A", type: "canceled", at: 10 },
    ];
    for (const order of permutations(events)) {
      const p = await person();
      await deliver(p, ...order);
      const { sub, status } = await standing(p);
      const label = order.map((event) => `${event.sub}.${event.type}`).join(" ");
      assert.deepEqual({ sub, status }, { sub: "B", status: "active" }, label);
    }
  });

  it("agrees with the provider for every short history, also with one late or repeated event", async () => {
    const NEXT: Record<string, Array<[string, string?]>> = {
      none: [["created"]],
      active: [["updated", "active"], ["past_due"], ["paused"], ["canceled"]],
      grace: [["updated", "active"], ["past_due"], ["paused"], ["canceled"]],
      paused: [["resumed"], ["canceled"]],
      ended: [],
    };
    const STATE: Record<string, string> = {
      created: "active",
      updated: "active",
      resumed: "active",
      past_due: "grace",
      paused: "paused",
      canceled: "ended",
    };
    const LENGTH = 4;
    const histories: Event[][] = [];
    (function grow(history: Event[], states: { A: string; B: string }) {
      if (history.length === LENGTH) return void histories.push(history);
      for (const sub of ["A", "B"] as const) {
        // The first subscription is A.
        if (sub === "B" && states.A === "none") continue;
        for (const [type, status] of NEXT[states[sub]]) {
          // 16 days apart: of two missed payments, one ran out and one did not.
          const at = (LENGTH - 1 - history.length) * 16 + 1;
          grow([...history, { sub, type, status, at }], { ...states, [sub]: STATE[type] });
        }
      }
    })([], { A: "none", B: "none" });

    /** What the provider's own order of events says, worked out without the database. */
    function truth(history: Event[]): string {
      const missed: number[] = [];
      const states: string[] = [];
      for (const sub of ["A", "B"]) {
        let state = "none";
        let since: number | null = null;
        for (const event of history.filter((candidate) => candidate.sub === sub)) {
          state = STATE[event.type];
          since = state === "grace" ? (since ?? event.at) : null;
        }
        states.push(state);
        if (since !== null && since < 30) missed.push(since);
      }
      if (states.includes("active")) return "active";
      if (missed.length > 0) return `grace since ${Math.min(...missed)}`;
      return states.includes("paused") ? "paused" : "ended";
    }

    const deliveries = histories.flatMap((history) => {
      const orders = [history];
      history.forEach((event, from) => {
        const others = history.filter((_, index) => index !== from);
        for (let to = from + 1; to < history.length; to += 1) {
          orders.push([...others.slice(0, to), event, ...others.slice(to)]);
        }
        if (from < history.length - 1) orders.push([...history, event]);
      });
      const expected = truth(history);
      return orders.map((order) => ({ order, expected }));
    });
    assert.ok(deliveries.length > 1_000, `${deliveries.length} deliveries`);

    const wrong: string[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        while (next < deliveries.length) {
          const index = next;
          next += 1;
          const { order, expected } = deliveries[index];
          const p = await person();
          const ids = new Map(order.map((event) => [event, `evt_${randomUUID()}`]));
          await deliver(p, ...order.map((event) => ({ ...event, id: ids.get(event) })));
          const { status, grace } = await standing(p);
          const got =
            status === "grace"
              ? `grace since ${grace}`
              : status === "cancelled" || status === "none"
                ? "ended"
                : status;
          if (got !== expected) {
            const events = order.map((event) => `${event.sub}.${event.type}@${event.at}`);
            wrong.push(`${events.join(" ")}: ${got}, provider says ${expected}`);
          }
        }
      })
    );
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${deliveries.length} are wrong`);
  });

  it("applies overlapping deliveries for one person one after the other", async () => {
    const p = await person();
    await deliver(p, { sub: "A", type: "created", at: 60 }, { sub: "B", type: "created", at: 30 });
    const both = await overlapping(
      () => deliver(p, { sub: "A", type: "canceled", at: 10 }),
      () => deliver(p, { sub: "B", type: "canceled", at: 9 })
    );
    assert.deepEqual(both, ["ok", "ok"]);
    assert.deepEqual(await standing(p), { sub: "B", status: "cancelled", grace: null, ended: 9 });

    // The first events of a person, when there is no row to wait for either.
    const running: Event = { sub: "A", type: "created", at: 20 };
    const ended: Event = { sub: "B", type: "canceled", at: 10 };
    for (const [first, second] of [
      [running, ended],
      [ended, running],
    ]) {
      const q = await person();
      await overlapping(
        () => deliver(q, first),
        () => deliver(q, second)
      );
      const { sub, status } = await standing(q);
      assert.deepEqual({ sub, status }, { sub: "A", status: "active" });
    }
  });

  it("finds a person by the customer of any of their subscriptions, and refuses a taken one", async () => {
    const p = await person();
    await deliver(p, { sub: "A", type: "created", at: 60 }, { sub: "B", type: "canceled", at: 30 });
    await pool!.query(
      "UPDATE paddle_subscriptions SET paddle_customer_id = $2 WHERE paddle_subscription_id = $1",
      [subId(p, "B"), `ctm_other_${p.tag}`]
    );
    // Neither the subscription nor its account is named in the event.
    const unnamed = providerEvent(p, { sub: "C", type: "paused", at: 5, noUserId: true });
    unnamed.data!.customer_id = `ctm_other_${p.tag}`;
    const result = await applyPaddleEvent(unnamed);
    assert.equal(result.kind === "applied" && result.userId, p.userId);

    const someoneElse = await person();
    await assert.rejects(
      deliver({ ...someoneElse, tag: p.tag }, { sub: "A", type: "canceled", at: 1 }),
      { code: "23505" }
    );
    assert.equal(await getSubscriptionStatus(p.userId), "active");
  });

  describe("two accounts with one provider customer", () => {
    /**
     * `first` bought A on the public page; `second` then bought B in the app
     * and paid with the address, so the customer, of `first`.
     */
    async function sharing(recorded: boolean) {
      const first = await person();
      const second = await person();
      if (recorded) await deliver(first, { sub: "A", type: "past_due", at: 20 });
      else await rowWithoutRecord(first, "grace", 20);
      await deliver(second, { sub: "B", type: "created", at: 15, customerOf: first });
      return { first, second };
    }
    const ofSecond = { sub: "B", status: "active", grace: null, ended: null };

    it("files an event without a user id by its subscription, not by its customer", async () => {
      for (const recorded of [false, true]) {
        const { first, second } = await sharing(recorded);
        await deliver(first, { sub: "A", ...renewal, at: 10, noUserId: true });
        assert.deepEqual(await standing(first), { ...ofSecond, sub: "A" }, "who pays has access");
        assert.deepEqual(await standing(second), ofSecond);

        await deliver(first, { sub: "A", type: "canceled", at: 5, noUserId: true });
        const { status, ended } = await standing(first);
        assert.deepEqual([status, ended], ["cancelled", 5], "who has ended has no access");
        assert.deepEqual(await standing(second), ofSecond);
        assert.deepEqual((await getPaddleIdentities(second.userId)).subscriptions, [
          subId(second, "B"),
        ]);
        await deliver(first, { sub: "B", type: "created", at: 1 });
        assert.equal(await getSubscriptionStatus(first.userId), "active", "can buy again");
      }
    });

    it("guesses no one for an unknown subscription, and says so", async (t) => {
      const warn = t.mock.method(console, "warn", () => {});
      const { first, second } = await sharing(false);
      const before = [await standing(first), await standing(second)];
      const unknown = providerEvent(first, { sub: "C", ...renewal, at: 3, noUserId: true });
      assert.deepEqual(await applyPaddleEvent(unknown), { kind: "unknown_user" });
      assert.equal(warn.mock.callCount(), 1);
      assert.match(String(warn.mock.calls[0].arguments[0]), /several accounts/);
      assert.deepEqual([await standing(first), await standing(second)], before);

      // A purchase on the public page belongs to the address it was paid with.
      const resolveByEmail: EmailResolver = async () => ({ userId: first.userId, isNew: false });
      const bought = await applyPaddleEvent(
        providerEvent(first, { sub: "C", type: "created", at: 2, noUserId: true }),
        { resolveByEmail }
      );
      assert.equal(bought.kind === "applied" && bought.userId, first.userId);
      assert.deepEqual(await standing(first), { ...ofSecond, sub: "C" });
      assert.deepEqual(await standing(second), ofSecond);
    });
  });

  it("delivers the first mail of a second subscription that does not hold the row", async () => {
    const p = await person();
    await deliver(
      p,
      { sub: "A", ...renewal, at: 9 },
      { sub: "B", type: "created", at: 5, endsAt: -20 }
    );
    assert.equal((await stored(p)).paddle_subscription_id, subId(p, "A"));
    const claim = await claimSubscriptionOnboardingDelivery({
      paddleSubscriptionId: subId(p, "B"),
      eventId: "evt_example",
      emailKind: "fyi",
    });
    assert.equal(claim.kind, "acquired");
  });

  describe("asking the provider before backups are deleted", () => {
    type Entity = Record<string, unknown>;
    type Answers = { subscriptions?: Record<string, Entity | number>; list?: Entity[] | number };

    const entity = (p: Person, sub: string, status: string, more: Entity = {}): Entity => ({
      id: subId(p, sub),
      customer_id: `ctm_${p.tag}`,
      status,
      updated_at: daysAgo(3).toISOString(),
      items: [{ price: { id: PRICE, product_id: "pro_example" } }],
      ...more,
    });

    let requests: string[] = [];
    /** Paddle as it answers: an entity by its id, the running ones of a customer, or a status. */
    const paddle =
      (answers: Answers, hasMore = false) =>
      async (path: string, init: RequestInit = {}): Promise<Response> => {
        requests.push(`${init.method ?? "GET"} ${path.split("?")[0].replace(/sub_.*/, ":id")}`);
        const id = decodeURIComponent(path.split("/")[2] ?? "");
        const answer = id ? (answers.subscriptions?.[id] ?? 404) : (answers.list ?? []);
        if (typeof answer === "number") return new Response("{}", { status: answer });
        return Response.json(
          id ? { data: answer } : { data: answer, meta: { pagination: { has_more: hasMore } } }
        );
      };
    const clean = (request: Parameters<typeof findRunningSubscriptions>[1]) =>
      expireCancelledSubscriptions({
        limit: 25,
        findRunning: (known) => findRunningSubscriptions(known, request),
      });

    /** A person whose only known subscription ended 45 days ago, with one backup. */
    async function lapsed(): Promise<Person & { backupId: string }> {
      await pool!.query("DELETE FROM users");
      await pool!.query("DELETE FROM r2_purge_queue");
      requests = [];
      const p = await person();
      await deliver(
        p,
        { sub: "A", type: "created", at: 90 },
        { sub: "A", type: "canceled", at: 45 }
      );
      return { ...p, backupId: await addBackup(p) };
    }

    it("deletes when nothing runs, and only then", async () => {
      const p = await lapsed();
      const result = await clean(
        paddle({
          subscriptions: { [subId(p, "A")]: entity(p, "A", "canceled") },
          // The sibling product shares the account and the customer.
          list: [
            entity(p, "S", "active", {
              items: [{ price: { id: "pri_sibling", product_id: SIBLING_PRODUCT } }],
            }),
          ],
        })
      );
      assert.deepEqual(result, {
        graceExpired: 0,
        downgraded: 1,
        prefixesEnqueued: 1,
        kept: 0,
        unanswered: 0,
        failed: 0,
      });
      assert.deepEqual(requests.sort(), ["GET /subscriptions", "GET /subscriptions/:id"]);
      assert.equal(await backupsOf(p), 0);
      assert.equal(
        await count(
          "FROM r2_purge_queue WHERE r2_prefix = $1",
          `users/${p.userId}/backups/${p.backupId}/`
        ),
        1
      );
      assert.equal((await stored(p)).status, "none");
    });

    it("keeps the backups of a person with a running subscription we did not know", async () => {
      const p = await lapsed();
      const answers: Answers = {
        subscriptions: { [subId(p, "A")]: entity(p, "A", "canceled") },
        list: [entity(p, "B", "active")],
      };
      const result = await clean(paddle(answers));
      assert.equal(await backupsOf(p), 1);
      assert.deepEqual([result.kept, result.downgraded], [1, 0]);
      assert.deepEqual(await standing(p), { sub: "B", status: "active", grace: null, ended: null });
    });

    it("keeps them for every running state and takes the provider's answer", async () => {
      for (const [status, effective, grace] of [
        ["active", "active", null],
        ["trialing", "active", null],
        ["past_due", "grace", 3],
        ["paused", "paused", null],
      ] as const) {
        const p = await lapsed();
        const result = await clean(
          paddle({ subscriptions: { [subId(p, "A")]: entity(p, "A", status) } })
        );
        assert.equal(await backupsOf(p), 1, status);
        assert.equal(result.kept, 1, status);
        const row = await standing(p);
        assert.deepEqual([row.status, row.grace], [effective, grace], status);
      }
    });

    it("keeps them without a usable answer, and asks again the next time", async () => {
      const p = await lapsed();
      const ended = { [subId(p, "A")]: entity(p, "A", "canceled") };
      const silences: Record<string, Parameters<typeof findRunningSubscriptions>[1]> = {
        "no connection": async () => Promise.reject(new TypeError("fetch failed")),
        "an error": paddle({ subscriptions: ended, list: 500 }),
        "an unknown id": paddle({ subscriptions: {} }),
        "another subscription": paddle({
          subscriptions: { [subId(p, "A")]: entity(p, "B", "canceled") },
        }),
        "an unknown state": paddle({
          subscriptions: { [subId(p, "A")]: entity(p, "A", "expired") },
        }),
        "part of the list": paddle({ subscriptions: ended }, true),
        "no list": async (path) =>
          path.includes("?")
            ? Response.json({ data: null })
            : Response.json({ data: ended[subId(p, "A")] }),
        "an unknown price": paddle({
          subscriptions: ended,
          list: [entity(p, "B", "active", { items: [{ price: { id: "pri_unknown" } }] })],
        }),
      };
      const before = await stored(p);
      for (const [name, request] of Object.entries(silences)) {
        const result = await clean(request);
        assert.equal(await backupsOf(p), 1, name);
        assert.deepEqual([result.unanswered, result.downgraded], [1, 0], name);
        assert.deepEqual(await stored(p), before, name);
      }
      assert.equal((await clean(paddle({ subscriptions: ended }))).downgraded, 1);
      assert.equal(await backupsOf(p), 0);
    });

    it("deletes them although a subscription of another account of the customer runs", async () => {
      const p = await lapsed();
      const other = await person();
      await deliver(other, { sub: "B", ...renewal, at: 20, customerOf: p });
      const { kept, downgraded } = await clean(
        paddle({
          subscriptions: { [subId(p, "A")]: entity(p, "A", "canceled") },
          list: [entity(other, "B", "active", { customer_id: `ctm_${p.tag}` })],
        })
      );
      assert.equal(await backupsOf(p), 0);
      assert.deepEqual([kept, downgraded], [0, 1]);
      assert.equal(await getSubscriptionStatus(other.userId), "active");
    });

    it("keeps them for one without an owner on record, and files it for no one", async () => {
      const p = await lapsed();
      const other = await person();
      await deliver(other, { sub: "B", ...renewal, at: 20, customerOf: p });
      for (const unowned of [{}, { custom_data: { user_id: randomUUID() } }]) {
        const { kept, downgraded } = await clean(
          paddle({
            subscriptions: { [subId(p, "A")]: entity(p, "A", "canceled") },
            list: [entity(p, "C", "active", unowned)],
          })
        );
        assert.equal(await backupsOf(p), 1);
        assert.deepEqual([kept, downgraded], [1, 0]);
        assert.equal((await stored(p)).paddle_subscription_id, subId(p, "A"));
        assert.equal(await getSubscriptionStatus(p.userId), "none");
      }
    });

    it("goes on with the others when one person fails, and counts the failure", async (t) => {
      t.mock.method(console, "error", () => {});
      const taken = async (status: string, at: number) => {
        // The subscription of this person's row is on record as someone else's.
        const q = await person();
        await rowWithoutRecord(q, status, at);
        await deliver(
          { ...(await person()), tag: q.tag },
          { sub: "B", type: "created", at: 90 },
          { sub: "A", type: "paused", at: 80 }
        );
        return q;
      };

      for (const [status, at] of [
        ["grace", 31],
        ["cancelled", 45],
      ] as const) {
        const p = await lapsed();
        const q = await taken(status, at);
        await addBackup(q);
        const result = await expireCancelledSubscriptions({
          limit: 25,
          findRunning: async () => [],
        });
        assert.deepEqual([result.failed, result.downgraded], [1, 1], status);
        assert.deepEqual([await backupsOf(p), await backupsOf(q)], [0, 1], status);
      }

      const p = await lapsed();
      const q = await person();
      await rowWithoutRecord(q, "cancelled", 45);
      const result = await expireCancelledSubscriptions({
        limit: 25,
        findRunning: async (known) => {
          if (known.subscriptions.includes(subId(q, "A"))) throw new Error("unexpected");
          return [];
        },
      });
      assert.deepEqual([result.failed, result.downgraded], [1, 1], "while asking");
      assert.equal(await backupsOf(p), 0);
    });

    it("cancels on account deletion what is the person's own, and nothing unclear", async (t) => {
      const warn = t.mock.method(console, "warn", () => {});
      const first = await person();
      const second = await person();
      await rowWithoutRecord(first, "active", 20);
      await deliver(second, { sub: "B", type: "created", at: 15, customerOf: first });

      const customer = { customer_id: `ctm_${first.tag}` };
      const list = [
        entity(first, "A", "active"),
        entity(first, "C", "active"),
        entity(second, "B", "active", customer),
        entity(second, "C", "active", { ...customer, custom_data: { user_id: second.userId } }),
      ];
      const answer = paddle({
        subscriptions: Object.fromEntries(list.map((data) => [data.id as string, data])),
        list,
      });
      const cancelled: string[] = [];
      process.env.PADDLE_API_KEY = "example";
      t.after(() => delete process.env.PADDLE_API_KEY);
      t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        const { pathname, search } = new URL(url);
        if (init.method !== "POST") return answer(pathname + search, init);
        cancelled.push(pathname.split("/")[2]);
        return Response.json({});
      });

      await deleteAccount(second.userId);
      assert.deepEqual(cancelled.sort(), [subId(second, "B"), subId(second, "C")].sort());
      assert.equal(await count("FROM users WHERE id = $1", second.userId), 0);
      assert.equal(await getSubscriptionStatus(first.userId), "active");
      assert.equal(warn.mock.callCount(), 1);
      assert.ok(JSON.stringify(warn.mock.calls[0].arguments).includes(subId(first, "C")));

      // The customer is now theirs alone, and so is what runs under it.
      cancelled.length = 0;
      list.splice(2);
      await deleteAccount(first.userId);
      assert.deepEqual(cancelled.sort(), [subId(first, "A"), subId(first, "C")].sort());
    });

    it("keeps them when an event restores access after the provider was asked", async () => {
      const p = await lapsed();
      const result = await expireCancelledSubscriptions({
        limit: 25,
        findRunning: async () => {
          await deliver(p, { sub: "B", type: "created", at: 0 });
          return [];
        },
      });
      assert.equal(await backupsOf(p), 1);
      assert.equal(result.downgraded, 0);
      assert.equal(await getSubscriptionStatus(p.userId), "active");
    });

    it("moves on to the next best subscription when grace runs out", async () => {
      const p = await lapsed();
      await deliver(
        p,
        { sub: "A", type: "past_due", at: 29 },
        { sub: "B", type: "paused", at: 40 }
      );
      assert.equal(await getSubscriptionStatus(p.userId), "grace");
      await pool!.query(
        `WITH record AS (
           UPDATE paddle_subscriptions SET past_due_at = ARRAY[$2::timestamptz]
           WHERE user_id = $1 AND status = 'grace'
         )
         UPDATE subscriptions SET grace_started_at = $2 WHERE user_id = $1`,
        [p.userId, daysAgo(31)]
      );
      assert.equal((await clean(paddle({}))).graceExpired, 1);
      assert.deepEqual(await standing(p), { sub: "B", status: "paused", grace: null, ended: null });
    });

    it("remembers that a subscription whose grace ran out is unpaid, not ended", async () => {
      const p = await lapsed();
      const q = await person();
      await rowWithoutRecord(q, "grace", 31);
      assert.equal((await clean(async () => Promise.reject(new Error("offline")))).graceExpired, 1);
      assert.deepEqual(await standing(q), { sub: "A", status: "cancelled", grace: 31, ended: 1 });
      assert.deepEqual((await getPaddleIdentities(q.userId)).running, [subId(q, "A")]);
      assert.equal(await backupsOf(p), 1);
    });
  });

  it("knows every subscription of a person that still runs at the provider", async () => {
    const p = await person();
    await deliver(
      p,
      { sub: "A", type: "past_due", at: 50 },
      { sub: "B", type: "canceled", at: 40 }
    );
    const known = await getPaddleIdentities(p.userId);
    assert.deepEqual(known.subscriptions.sort(), [subId(p, "A"), subId(p, "B")]);
    assert.deepEqual(known.running, [subId(p, "A")], "unpaid for long is not ended");
    assert.deepEqual(known.customers, [`ctm_${p.tag}`]);
  });
});

describe("hosted-backup rows from before the records (Postgres)", { skip: !DATABASE_URL }, () => {
  before(openSchema);
  after(closeSchema);

  it("changes no one by the migration, then counts each row as its own record", async () => {
    const people = {
      active: await person(),
      grace: await person(),
      cancelled: await person(),
      none: await person(),
    };
    const write = (p: Person, status: string, at: number, eventId: string) =>
      pool!.query(
        `INSERT INTO subscriptions (
           user_id, paddle_subscription_id, paddle_customer_id, status, plan,
           grace_started_at, cancel_started_at, provider_event_occurred_at, provider_event_id
         ) VALUES ($1, $2, $3, $4, 'pri_example', $5, $6, $7, $8)
         ON CONFLICT (user_id) DO UPDATE SET
           status = EXCLUDED.status,
           provider_event_occurred_at = EXCLUDED.provider_event_occurred_at,
           provider_event_id = EXCLUDED.provider_event_id`,
        [
          p.userId,
          subId(p, "A"),
          `ctm_${p.tag}`,
          status,
          status === "grace" ? daysAgo(at) : null,
          status === "cancelled" || status === "none" ? daysAgo(at) : null,
          daysAgo(at),
          eventId,
        ]
      );
    await write(people.active, "active", 50, "evt_1");
    await write(people.grace, "grace", 20, "evt_1");
    await write(people.cancelled, "cancelled", 10, "evt_1");
    await write(people.none, "none", 60, "evt_1");
    const all = async () =>
      (await pool!.query("SELECT * FROM subscriptions ORDER BY user_id")).rows as unknown[];
    const before = await all();

    await pool!.query(migration(RECORDS_MIGRATION));
    assert.deepEqual(await all(), before);
    assert.equal(await count("FROM paddle_subscriptions"), 0);

    // An ended second subscription takes nothing from the first.
    for (const p of Object.values(people)) await deliver(p, { sub: "B", type: "canceled", at: 90 });
    const row = (sub: string, status: string, grace: number | null, ended: number | null) => ({
      sub,
      status,
      grace,
      ended,
    });
    assert.deepEqual(await standing(people.active), row("A", "active", null, null));
    assert.deepEqual(await standing(people.grace), row("A", "grace", 20, null));
    assert.deepEqual(await standing(people.cancelled), row("A", "cancelled", null, 10));
    assert.deepEqual(await standing(people.none), row("A", "none", null, 60));

    // Code from before the records still writes the row alone, during a deploy
    // or after a rollback: what it wrote counts as the newest event.
    await write(people.active, "paused", 5, "evt_2");
    await deliver(people.active, { sub: "B", type: "canceled", at: 90 });
    assert.deepEqual(await standing(people.active), row("A", "paused", null, null));
  });
});

describe("hosted-backup refresh tokens (Postgres)", { skip: !DATABASE_URL }, () => {
  before(openSchema);
  after(closeSchema);
  afterEach(() => __setHostedBackupSqlForTests(taggedSql(pool!)));

  const KDF = { algorithm: "argon2id", memory: 65536, iterations: 3, parallelism: 4 } as const;

  async function personWithPassphrase(serverPasswordHash = "hash"): Promise<Person> {
    const p = await person();
    await insertAuthCredentials({
      userId: p.userId,
      serverPasswordHash,
      clientSalt: new Uint8Array(16),
      kdfParams: KDF,
      wrappedDek: new Uint8Array(60),
      recoveryKeyVerifier: "verifier",
      recoveryKeyWrappedDek: new Uint8Array(60),
    });
    return p;
  }

  const recover = (p: Person) =>
    recoverFinalizeAtomic({
      jti: randomUUID(),
      userId: p.userId,
      serverPasswordHash: "new hash",
      clientSalt: new Uint8Array(16),
      kdfParams: KDF,
      wrappedDek: new Uint8Array(60),
    });

  const liveTokens = (p: Person) =>
    count("FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL", p.userId);

  it("treats the second of two overlapping uses of one token as reuse", async () => {
    const p = await personWithPassphrase();
    const issued = await issueFreshChain(p.userId, 0);
    const otherDevice = await issueFreshChain(p.userId, 0);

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
    assert.deepEqual(uses.map(code).sort(), ["REFRESH_REUSE_DETECTED", "ok"]);

    const live = (chainId: string) =>
      count("FROM refresh_tokens WHERE chain_id = $1 AND revoked_at IS NULL", chainId);
    assert.equal(await live(issued.row.chain_id), 0, "the token handed out is revoked too");
    assert.equal(await live(otherDevice.row.chain_id), 1, "another sign-in is left alone");
  });

  it("leaves no live token when a reuse is refused during a rotation", async () => {
    const p = await personWithPassphrase();
    const spent = await issueFreshChain(p.userId, 0);
    const current = await rotateRefreshToken(spent.token);
    const outcome = await overlapping(
      () => rotateRefreshToken(current.token),
      () => rotateRefreshToken(spent.token)
    );
    assert.deepEqual(outcome, ["ok", "REFRESH_REUSE_DETECTED"]);
    assert.equal(await liveTokens(p), 0);
  });

  it("ends the whole sign-in on logout, also during or just after a rotation", async () => {
    const p = await personWithPassphrase();
    const otherDevice = await issueFreshChain(p.userId, 0);
    const during = await issueFreshChain(p.userId, 0);
    const outcome = await overlapping(
      () => rotateRefreshToken(during.token),
      () => revokeRefreshTokenByValue(during.token)
    );
    assert.deepEqual(outcome, ["ok", "ok"]);
    assert.equal(await liveTokens(p), 1, "during");

    const justBefore = await issueFreshChain(p.userId, 0);
    await rotateRefreshToken(justBefore.token);
    await revokeRefreshTokenByValue(justBefore.token);
    assert.equal(await liveTokens(p), 1, "just after");
    await rotateRefreshToken(otherDevice.token);
  });

  it("leaves nothing to a rotation or a sign-in that a recovery overtakes", async () => {
    const p = await personWithPassphrase();
    const issued = await issueFreshChain(p.userId, 0);
    let rotated: Awaited<ReturnType<typeof rotateRefreshToken>> | undefined;
    const outcome = await overlapping(
      async () => (rotated = await rotateRefreshToken(issued.token)),
      () => recover(p),
      // Its passphrase was checked before the recovery replaced it.
      () => issueFreshChain(p.userId, 0)
    );
    assert.deepEqual(outcome, ["ok", "ok", "INVALID_CREDENTIALS"]);
    assert.equal(await liveTokens(p), 0);
    assert.equal(rotated?.row.recovery_generation, 0, "its access token counts as an old one");
  });

  it("refuses every sign-in from before a recovery and accepts every one from after it", async () => {
    const seed = "6d".repeat(32);
    process.env.ENDSTATE_JWT_PRIVATE_KEY_HEX = seed;
    process.env.ENDSTATE_JWT_ACTIVE_KID = "after-recovery";
    const { publicKey } = await ed.keygenAsync(new Uint8Array(Buffer.from(seed, "hex")));
    __setKeysProvider(async () => [
      {
        kid: "after-recovery",
        public_key: publicKey,
        algorithm: "EdDSA",
        created_at: new Date().toISOString(),
        retired_at: null,
      },
    ]);
    const request = (body: object | null, token?: string) =>
      new Request("https://test.local/api", {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: body && JSON.stringify(body),
      }) as unknown as NextRequest;
    type Tokens = { accessToken: string; refreshToken: string };
    const tokens = async (response: Response) => {
      assert.equal(response.status, 200);
      return (await response.json()) as Tokens;
    };

    const oldSecret = Buffer.alloc(32, 1);
    const newSecret = Buffer.alloc(32, 2);
    const p = await personWithPassphrase(await hashServerSecret(oldSecret));
    await rowWithoutRecord(p, "active", 1);
    const backupId = await addBackup(p);
    const signIn = async (secret: Buffer) =>
      tokens(
        await login(
          request({ email: `${p.tag}@example.com`, serverPassword: secret.toString("base64") })
        )
      );
    const deleteBackup = (token: string) =>
      backupDelete(request(null, token), { params: Promise.resolve({ backupId }) });

    const lost = await signIn(oldSecret);
    const page = await mintBrowserSession(p.userId, 0);
    const { token: recoveryToken } = await mintRecoveryToken({ userId: p.userId });
    const recovered = await tokens(
      await recoverFinalize(
        request(
          {
            newServerPassword: newSecret.toString("base64"),
            newSalt: Buffer.alloc(16).toString("base64"),
            newKdfParams: KDF,
            newWrappedDEK: Buffer.alloc(60).toString("base64"),
          },
          recoveryToken
        )
      )
    );

    for (const response of [
      await deleteBackup(lost.accessToken),
      await accountDelete(request(null, lost.accessToken)),
      await accountPageOpen(request(null, lost.accessToken)),
    ]) {
      assert.equal(response.status, 401);
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, "TOKEN_EXPIRED");
    }
    await assert.rejects(redeemBrowserSession(page.sessionToken), { code: "TOKEN_EXPIRED" });
    assert.equal((await refresh(request({ refreshToken: lost.refreshToken }))).status, 401);
    assert.equal(await backupsOf(p), 1);

    const refreshed = await tokens(
      await refresh(request({ refreshToken: recovered.refreshToken }))
    );
    const signedIn = await signIn(newSecret);
    for (const { accessToken } of [recovered, refreshed, signedIn]) {
      const opened = await accountPageOpen(request(null, accessToken));
      assert.equal(opened.status, 200);
      const { sessionToken } = (await opened.json()) as { sessionToken: string };
      assert.equal((await redeemBrowserSession(sessionToken)).userId, p.userId);
    }
    assert.equal((await deleteBackup(recovered.accessToken)).status, 200);
    assert.equal(await backupsOf(p), 0);

    // An account that is gone has nothing to protect: repeating its deletion still succeeds.
    await deleteUserCascade(p.userId);
    assert.equal((await requireAuth(request(null, recovered.accessToken))).userId, p.userId);
  });

  it("deletes an account during a rotation", async () => {
    const p = await personWithPassphrase();
    const issued = await issueFreshChain(p.userId, 0);
    const outcome = await overlapping(
      () => rotateRefreshToken(issued.token),
      () => deleteUserCascade(p.userId)
    );
    assert.deepEqual(outcome, ["ok", "ok"]);
    assert.equal(await count("FROM users WHERE id = $1", p.userId), 0);
    assert.equal(await count("FROM refresh_tokens WHERE user_id = $1", p.userId), 0);
  });
});
