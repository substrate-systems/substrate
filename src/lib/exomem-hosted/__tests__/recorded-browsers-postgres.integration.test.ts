import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  findExomemSessionByDigest,
  type ExomemSql,
} from "../db";
import { drainExomemEmailOutbox } from "../email-outbox";
import { setOperationalEventSinkForTests } from "../observability";
import {
  MAX_RECORDED_BROWSERS,
  NEW_BROWSER_EMAIL_LIMIT,
  recordBrowserSignIn,
  type SigningInBrowser,
} from "../recorded-browsers";
import { mintSignInDeviceCookie } from "../sign-in-device";
import { signOutEverywhere } from "../sign-out-everywhere";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { testBrowser } from "./signing-in-browser";

// The recorded browsers, their email and "Sign out everywhere" against real PostgreSQL. The ways to
// sign in are proved beside their own flows; here each sign-in is the row lock and the record.

process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 11).toString("base64url");

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const MIGRATIONS = resolve(process.cwd(), "migrations");
const RECORDED_BROWSERS_MIGRATION = readdirSync(MIGRATIONS).find((file) =>
  file.endsWith("_exomem_recorded_browsers.sql")
)!;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FIREFOX_ON_ANDROID = "Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0";
const FIREFOX_ON_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";

type Owner = { userId: string; tenantId: string; email: string };
type SentEmail = Parameters<
  NonNullable<NonNullable<Parameters<typeof drainExomemEmailOutbox>[1]>["sendEmail"]>
>[0];

let pool: Pool;
let schema: string;
let migrationsBefore: string;
let ownerOfToday: Owner;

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

async function seedOwner(input: { timeZone?: string; reviewer?: boolean } = {}): Promise<Owner> {
  const email = `browser-owner-${randomUUID()}@example.test`;
  const user = await pool.query<{ id: string }>(
    "INSERT INTO exomem_users (email) VALUES ($1) RETURNING id",
    [email]
  );
  const userId = user.rows[0]!.id;
  const tenant = await pool.query<{ id: string }>(
    `INSERT INTO exomem_tenants (owner_user_id, status, desired_state, time_zone, marketplace_reviewer_purpose)
     VALUES ($1, 'active', 'running', $2, $3) RETURNING id`,
    [userId, input.timeZone ?? null, input.reviewer ?? false]
  );
  return { userId, tenantId: tenant.rows[0]!.id, email };
}

/** What every way to sign in does: the account's row lock, then the record. */
const signIn = (
  owner: Owner,
  browser: SigningInBrowser = testBrowser(),
  more: { opensAccount?: boolean; timeZoneBefore?: string | null } = {}
) =>
  interactiveTransaction(async (tx) => {
    await tx`SELECT 1 FROM exomem_tenants WHERE id = ${owner.tenantId}::uuid FOR UPDATE`;
    await recordBrowserSignIn(tx, { tenantId: owner.tenantId, browser, ...more });
  });

type OutboxEmail = {
  recipient: string;
  recipient_time_zone: string | null;
  state: string;
  due_at: Date;
  not_before: Date;
};

async function emails(owner: Owner): Promise<OutboxEmail[]> {
  const { rows } = await pool.query<OutboxEmail>(
    `SELECT recipient::text AS recipient, recipient_time_zone, state, due_at, not_before
     FROM exomem_email_outbox WHERE tenant_id = $1 AND kind = 'new_browser_sign_in' ORDER BY due_at`,
    [owner.tenantId]
  );
  return rows;
}

const waiting = (rows: OutboxEmail[]) => rows.filter((row) => row.due_at.getTime() > Date.now());

async function browserRows(owner: Owner): Promise<{ digest: string; signed_in: Date }[]> {
  const { rows } = await pool.query(
    `SELECT encode(browser_digest, 'hex') AS digest, last_signed_in_at AS signed_in
     FROM exomem_recorded_browsers WHERE tenant_id = $1 ORDER BY last_signed_in_at DESC`,
    [owner.tenantId]
  );
  return rows;
}

/** Lets `hours` pass for the account's emails. */
async function pass(owner: Owner, hours: number): Promise<void> {
  await pool.query(
    `UPDATE exomem_email_outbox
     SET due_at = due_at - $2 * interval '1 hour', not_before = not_before - $2 * interval '1 hour'
     WHERE tenant_id = $1`,
    [owner.tenantId, hours]
  );
}

/** Sends what is due and returns the account's new-browser emails among it. */
async function deliver(owner: Owner): Promise<SentEmail[]> {
  const sent: SentEmail[] = [];
  // One drain sends a bounded number, and other cases leave emails of their own.
  for (let before = -1; before < sent.length; ) {
    before = sent.length;
    await drainExomemEmailOutbox(
      {},
      {
        publicBaseUrl: "https://example.test",
        sendEmail: async (input) => {
          sent.push(input);
          return { success: true };
        },
      }
    );
  }
  return sent.filter((email) => email.to === owner.email);
}

async function ownerSession(owner: Owner) {
  const digest = randomBytes(32);
  await pool.query(
    `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
     VALUES ($1, $2, $3, $4, now() + interval '1 hour', now(), ARRAY['email_code'])`,
    [owner.userId, owner.tenantId, digest, randomBytes(32)]
  );
  const session = await findExomemSessionByDigest(digest);
  assert.ok(session);
  return session;
}

async function liveSessions(owner: Owner): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM exomem_sessions WHERE tenant_id = $1 AND revoked_at IS NULL",
    [owner.tenantId]
  );
  return rows[0]!.n;
}

/** Runs `work` while the table of browsers is missing, so each statement on it fails. */
async function withoutBrowserTable<T>(work: () => Promise<T>): Promise<T> {
  await pool.query("ALTER TABLE exomem_recorded_browsers RENAME TO recorded_browsers_away");
  try {
    return await work();
  } finally {
    await pool.query("ALTER TABLE recorded_browsers_away RENAME TO exomem_recorded_browsers");
  }
}

describe("recorded browsers on PostgreSQL", { skip: !databaseUrl }, () => {
  before(async () => {
    schema = `recorded_browsers_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.end();
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);

    // An account that exists when the migration runs, as every account of today does.
    migrationsBefore = mkdtempSync(join(tmpdir(), "exomem-recorded-browsers-migrations-"));
    for (const name of readdirSync(MIGRATIONS).filter(
      (file) => file < RECORDED_BROWSERS_MIGRATION
    )) {
      copyFileSync(join(MIGRATIONS, name), join(migrationsBefore, name));
    }
    await applyMigrations({ databaseUrl: scoped.toString(), migrationsDir: migrationsBefore });
    pool = new Pool({ connectionString: scoped.toString(), max: 8 });
    ownerOfToday = await seedOwner();
    await applyMigrations({ databaseUrl: scoped.toString() });

    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(interactiveTransaction);
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    setOperationalEventSinkForTests(null);
    await pool?.end();
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    rmSync(migrationsBefore, { recursive: true, force: true });
  });

  describe("which sign-in sends the email", () => {
    it("sends none when the sign-in opens the account, nor from a recorded browser, whose record each sign-in renews", async () => {
      const owner = await seedOwner();
      const browser = testBrowser();
      await signIn(owner, browser, { opensAccount: true });
      await pool.query(
        "UPDATE exomem_recorded_browsers SET last_signed_in_at = now() - interval '399 days' WHERE tenant_id = $1",
        [owner.tenantId]
      );
      await signIn(owner, browser);

      const rows = await browserRows(owner);
      assert.equal(rows.length, 1);
      assert.ok(Date.now() - rows[0]!.signed_in.getTime() < HOUR, "the sign-in renews the record");
      assert.deepEqual(await emails(owner), []);

      await signIn(owner);
      assert.equal((await emails(owner)).length, 1, "another browser is new");
    });

    it("accepts a sign-in device cookie from before the release, for its own account only", async () => {
      const before = new Date(Date.now() - DAY);
      const cookie = (tenantId: string, now: Date) => ({
        deviceCookie: mintSignInDeviceCookie(tenantId, { now }),
      });
      const browser = testBrowser(cookie(ownerOfToday.tenantId, before));
      await signIn(ownerOfToday, browser);
      await signIn(ownerOfToday, { ...browser, deviceCookie: null });
      assert.deepEqual(await emails(ownerOfToday), []);
      assert.equal((await browserRows(ownerOfToday)).length, 1);

      const later = await seedOwner();
      // Ahead of the migration's time by less than the clock skew that the cookie's check allows.
      const afterRelease = new Date(Date.now() + 60_000);
      await signIn(ownerOfToday, testBrowser(cookie(ownerOfToday.tenantId, afterRelease)));
      assert.equal((await emails(ownerOfToday)).length, 1, "a cookie from after the release");
      await signIn(ownerOfToday, testBrowser(cookie(later.tenantId, before)));
      assert.equal((await emails(ownerOfToday)).length, 2, "another account's cookie");
      await signIn(later, testBrowser(cookie(later.tenantId, before)));
      assert.equal((await emails(later)).length, 1, "an account from after the release");
    });

    it("accepts no device cookie from before a recovery or a reset that came before the release", async () => {
      const owner = await seedOwner();
      const recoveredAt = new Date(Math.floor((Date.now() - DAY) / 1000) * 1000 + 500);
      await pool.query(
        "UPDATE exomem_tenants SET device_cookie_counts_until = now(), recovered_at = $2 WHERE id = $1",
        [owner.tenantId, recoveredAt]
      );
      const signedInAt = (now: Date) =>
        testBrowser({ deviceCookie: mintSignInDeviceCookie(owner.tenantId, { now }) });
      // The cookie counts whole seconds, so this one says half a second before the recovery.
      await signIn(owner, signedInAt(recoveredAt));
      assert.deepEqual(await emails(owner), [], "the browser that the owner came back with");
      await signIn(owner, signedInAt(new Date(recoveredAt.getTime() - 1_000)));
      assert.equal((await emails(owner)).length, 1, "a browser that the recovery signed out");
    });

    it("records one browser of two accounts as two rows that cannot be matched, and tells both owners", async () => {
      const [one, two] = [await seedOwner(), await seedOwner()];
      const browser = testBrowser();
      await signIn(one, browser);
      await signIn(two, browser);
      const [first, second] = [await browserRows(one), await browserRows(two)];
      assert.deepEqual([first.length, second.length], [1, 1]);
      assert.notEqual(first[0]!.digest, second[0]!.digest);
      assert.deepEqual([(await emails(one)).length, (await emails(two)).length], [1, 1]);
    });

    it("records nothing for a reviewer's account", async () => {
      const reviewer = await seedOwner({ reviewer: true });
      await signIn(reviewer);
      assert.deepEqual(await browserRows(reviewer), []);
      assert.deepEqual(await emails(reviewer), []);
    });

    it("drops the browser that signed in longest ago when one more than the limit signs in", async () => {
      const owner = await seedOwner();
      await pool.query(
        `INSERT INTO exomem_recorded_browsers (tenant_id, browser_digest, last_signed_in_at)
         SELECT $1::uuid, decode(md5(n::text) || md5(n::text), 'hex'), now() - n * interval '1 day'
         FROM generate_series(1, $2::int) AS n`,
        [owner.tenantId, MAX_RECORDED_BROWSERS]
      );
      const full = await browserRows(owner);
      await signIn(owner);
      const now = await browserRows(owner);
      assert.equal(now.length, MAX_RECORDED_BROWSERS);
      assert.deepEqual(
        now.slice(1).map((row) => row.digest),
        full.slice(0, -1).map((row) => row.digest)
      );
    });
  });

  describe("the email", () => {
    it("names the browser and the time in the zone from before the sign-in, and goes to the account's address", async () => {
      const owner = await seedOwner({ timeZone: "Europe/Helsinki" });
      await interactiveTransaction(async (tx) => {
        // The stranger's sign-in stores its own zone before the browser is recorded.
        await tx`UPDATE exomem_tenants SET time_zone = 'Asia/Tokyo' WHERE id = ${owner.tenantId}::uuid`;
        await recordBrowserSignIn(tx, {
          tenantId: owner.tenantId,
          browser: testBrowser({ userAgent: FIREFOX_ON_ANDROID }),
          timeZoneBefore: "Europe/Helsinki",
        });
      });
      const [queued, ...others] = await emails(owner);
      assert.deepEqual(others, []);
      assert.equal(queued!.recipient, owner.email);
      assert.equal(queued!.recipient_time_zone, "Europe/Helsinki");

      const [sent, ...more] = await deliver(owner);
      assert.deepEqual(more, []);
      assert.match(
        sent!.textContent,
        /Firefox on Android signed in to your Evermatter on \d{1,2} \p{L}+, \d{2}:\d{2} \(GMT\+[23]\)\./u
      );
      assert.doesNotMatch(sent!.textContent, /More browsers may have signed in/);
      assert.doesNotMatch(sent!.textContent, /passkey/, "this account holds no factor");
    });

    it("keeps an unknown zone unknown, whatever zone the sign-in stores", async () => {
      const owner = await seedOwner({ timeZone: "Asia/Tokyo" });
      await signIn(owner, testBrowser(), { timeZoneBefore: null });
      assert.equal((await emails(owner))[0]!.recipient_time_zone, null);
    });

    it("tells an owner with a factor to remove the ones they do not know first", async () => {
      const owner = await seedOwner();
      await signIn(owner);
      // Stored after the sign-in, as a stranger would do it.
      await pool.query(
        `INSERT INTO exomem_totp_authenticators (tenant_id, secret_envelope, confirmed_at)
         VALUES ($1, '{"sealed":"opaque"}'::jsonb, now())`,
        [owner.tenantId]
      );
      const [sent] = await deliver(owner);
      assert.match(
        sent!.textContent,
        /remove every passkey and authenticator app that you don’t know, replace your recovery code, then/
      );
    });

    it("sends three, then one further email for the rest, which names the sign-in that queued it", async () => {
      const owner = await seedOwner();
      const fourth = NEW_BROWSER_EMAIL_LIMIT;
      for (let index = 0; index < 6; index += 1) {
        await signIn(
          owner,
          testBrowser({ userAgent: index === fourth ? FIREFOX_ON_ANDROID : FIREFOX_ON_LINUX })
        );
      }
      const rows = await emails(owner);
      assert.equal(rows.length, NEW_BROWSER_EMAIL_LIMIT + 1);
      const [further, ...others] = waiting(rows);
      assert.deepEqual(others, [], "one email waits for the whole pause");
      const wait = further!.not_before.getTime() - rows[0]!.due_at.getTime();
      assert.ok(
        wait >= DAY && wait < DAY + 10,
        `the pause ends with the first email's day: ${wait}`
      );
      assert.equal((await browserRows(owner)).length, 6, "each browser is recorded");
      assert.equal((await deliver(owner)).length, NEW_BROWSER_EMAIL_LIMIT);

      await pass(owner, 23);
      assert.deepEqual(await deliver(owner), [], "the further email still waits");
      await pass(owner, 2);
      const [sent, ...more] = await deliver(owner);
      assert.deepEqual(more, []);
      assert.match(sent!.textContent, /Firefox on Android signed in to your Evermatter on /);
      assert.match(sent!.textContent, /More browsers may have signed in since then\./);

      await signIn(owner);
      assert.deepEqual(waiting(await emails(owner)), [], "the next new browser is told at once");
      assert.equal((await deliver(owner)).length, 1);
    });

    it("does not count an email that reached nobody", async () => {
      const owner = await seedOwner();
      for (let index = 0; index < NEW_BROWSER_EMAIL_LIMIT; index += 1) await signIn(owner);
      await pool.query(
        `UPDATE exomem_email_outbox SET state = 'failed', payload_ciphertext = NULL
         WHERE id = (SELECT id FROM exomem_email_outbox WHERE tenant_id = $1 ORDER BY due_at LIMIT 1)`,
        [owner.tenantId]
      );
      await signIn(owner);
      assert.deepEqual(waiting(await emails(owner)), []);
      await signIn(owner);
      assert.equal(waiting(await emails(owner)).length, 1, "the three others are the limit again");
    });

    it("counts sign-ins at the same moment one after the other", async () => {
      const owner = await seedOwner();
      const same = testBrowser();
      await Promise.all([signIn(owner, same), signIn(owner, same)]);
      assert.equal((await browserRows(owner)).length, 1);
      assert.equal((await emails(owner)).length, 1, "one browser sends one email");

      const crowd = await seedOwner();
      await Promise.all(Array.from({ length: 6 }, () => signIn(crowd)));
      const rows = await emails(crowd);
      assert.equal(rows.length, NEW_BROWSER_EMAIL_LIMIT + 1);
      assert.equal(waiting(rows).length, 1);
      assert.equal((await browserRows(crowd)).length, 6);
    });

    it("counts a changed address on its own, and still sends the old one its waiting email", async () => {
      const owner = await seedOwner();
      for (let index = 0; index <= NEW_BROWSER_EMAIL_LIMIT; index += 1) await signIn(owner);
      assert.equal(waiting(await emails(owner)).length, 1);
      await deliver(owner);

      const moved = { ...owner, email: `moved-${randomUUID()}@example.test` };
      await pool.query("UPDATE exomem_users SET email = $2 WHERE id = $1", [
        owner.userId,
        moved.email,
      ]);
      await signIn(moved);
      assert.equal((await deliver(moved)).length, 1, "the new address hears at once");
      await pass(owner, 25);
      assert.equal((await deliver(owner)).length, 1, "the old address hears about the pause");
    });
  });

  it("signs in all the same when the record fails, logs the kind of error and no content, and tells the owner at the next sign-in", async () => {
    const owner = await seedOwner();
    const browser = testBrowser({ userAgent: FIREFOX_ON_LINUX });
    const events: string[] = [];
    setOperationalEventSinkForTests((line) => events.push(line));
    const signInWithSession = () =>
      interactiveTransaction(async (tx) => {
        await tx`
          INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
          VALUES (${owner.userId}::uuid, ${owner.tenantId}::uuid, ${randomBytes(32)}, ${randomBytes(32)},
                  now() + interval '1 hour', now(), ARRAY['email_code'])
        `;
        await recordBrowserSignIn(tx, { tenantId: owner.tenantId, browser });
      });
    try {
      await withoutBrowserTable(signInWithSession);
      // Here the row is written and the email is not, so the row must go again.
      const key = process.env.EXOMEM_CONTROL_PLANE_KEY;
      delete process.env.EXOMEM_CONTROL_PLANE_KEY;
      try {
        await signInWithSession();
      } finally {
        process.env.EXOMEM_CONTROL_PLANE_KEY = key;
      }
    } finally {
      setOperationalEventSinkForTests(null);
    }
    assert.equal(await liveSessions(owner), 2);
    assert.deepEqual(await browserRows(owner), []);
    assert.equal(events.length, 2);
    // The SQLSTATE of a missing table, then the class of an error that is not PostgreSQL's.
    assert.deepEqual(
      events.map((line) => (JSON.parse(line) as { reason?: string }).reason),
      ["42P01", "ExomemHostedError"]
    );
    for (const line of events) {
      assert.match(line, /access\.recorded_browser\.failed/);
      assert.ok(!line.includes(browser.token) && !line.includes("Firefox"), line);
    }

    await signInWithSession();
    assert.equal((await emails(owner)).length, 1);
  });

  describe("sign out everywhere", () => {
    /** An app with a live grant, a token family, an access token and an approval nobody exchanged. */
    async function connectApp(owner: Owner): Promise<void> {
      const client = await pool.query<{ id: string }>(
        "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
      );
      const clientId = client.rows[0]!.id;
      const grant = await pool.query<{ id: string }>(
        `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
         VALUES ($1, $2, $3, 'https://example.test/mcp', ARRAY['exomem.read']) RETURNING id`,
        [owner.userId, owner.tenantId, clientId]
      );
      await pool.query(
        "INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at) VALUES ($1, $2, now() + interval '1 day')",
        [grant.rows[0]!.id, clientId]
      );
      await pool.query(
        `INSERT INTO exomem_oauth_authorization_codes (
           code_digest, grant_id, client_id, redirect_uri, resource, pkce_challenge, expires_at
         ) VALUES ($1, $2, $3, 'http://127.0.0.1/callback', 'https://example.test/mcp', $4, now() + interval '1 minute')`,
        [randomBytes(32), grant.rows[0]!.id, clientId, randomBytes(32).toString("base64url")]
      );
    }

    /** What signs somebody in to the account or is about to, and what its apps hold. */
    async function accessTo(owner: Owner) {
      const { rows } = await pool.query(
        `SELECT
           (SELECT count(*)::int FROM exomem_sessions WHERE tenant_id = $1 AND revoked_at IS NULL) AS sessions,
           (SELECT count(*)::int FROM exomem_sign_in_pending WHERE tenant_id = $1) AS second_steps,
           (SELECT count(*)::int FROM exomem_email_changes WHERE tenant_id = $1) AS email_changes,
           (SELECT magic_link_generation::int FROM exomem_tenants WHERE id = $1) AS code_generation,
           (SELECT count(*)::int FROM exomem_oauth_authorization_codes AS code
              JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = code.grant_id
              WHERE oauth_grant.tenant_id = $1 AND code.consumed_at IS NULL) AS approvals,
           (SELECT count(*)::int FROM exomem_oauth_grants WHERE tenant_id = $1 AND revoked_at IS NULL) AS grants,
           (SELECT count(*)::int FROM exomem_oauth_token_families AS family
              JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = family.grant_id
              WHERE oauth_grant.tenant_id = $1 AND family.revoked_at IS NULL) AS families`,
        [owner.tenantId]
      );
      return rows[0] as Record<string, number>;
    }

    async function signedInOwner() {
      const owner = await seedOwner();
      const session = await ownerSession(owner);
      await ownerSession(owner);
      await pool.query(
        `INSERT INTO exomem_sign_in_pending (secret_digest, tenant_id, expires_at)
         VALUES ($1, $2, now() + interval '10 minutes')`,
        [randomBytes(32), owner.tenantId]
      );
      await pool.query(
        `INSERT INTO exomem_email_changes (
           tenant_id, original_email, proposed_email, confirmation_digest, cancellation_digest, expires_at
         ) VALUES ($1, $2, 'moved@example.test', $3, $4, now() + interval '1 hour')`,
        [owner.tenantId, owner.email, randomBytes(32), randomBytes(32)]
      );
      await connectApp(owner);
      return { owner, session };
    }

    it("ends every session, second step, address change, unused code and approval of this account only, and keeps its apps", async () => {
      const [mine, other] = [await signedInOwner(), await signedInOwner()];
      const [before, otherBefore] = [await accessTo(mine.owner), await accessTo(other.owner)];
      assert.deepEqual(before, {
        sessions: 2,
        second_steps: 1,
        email_changes: 1,
        code_generation: before.code_generation,
        approvals: 1,
        grants: 1,
        families: 1,
      });

      await signOutEverywhere(mine.session, testBrowser());

      assert.deepEqual(await accessTo(mine.owner), {
        sessions: 0,
        second_steps: 0,
        email_changes: 0,
        // An emailed code counts only for the generation that it was sent in.
        code_generation: before.code_generation! + 1,
        approvals: 0,
        grants: 1,
        families: 1,
      });
      assert.deepEqual(await accessTo(other.owner), otherBefore);
    });

    it("keeps only the browser that asks, under a new token, and ends the proof by an old device cookie", async () => {
      const owner = await seedOwner();
      await pool.query(
        "UPDATE exomem_tenants SET device_cookie_counts_until = now() WHERE id = $1",
        [owner.tenantId]
      );
      const asking = testBrowser();
      await signIn(owner, asking, { opensAccount: true });
      const [held] = await browserRows(owner);
      const stranger = testBrowser();
      await signIn(owner, stranger);

      const { browserToken } = await signOutEverywhere(await ownerSession(owner), asking);
      const kept = await browserRows(owner);
      assert.equal(kept.length, 1);
      assert.notEqual(kept[0]!.digest, held!.digest);
      const told = (await emails(owner)).length;
      await signIn(owner, { ...asking, token: browserToken });
      assert.equal((await emails(owner)).length, told, "the asking browser signs in silently");
      await signIn(owner, asking);
      assert.equal((await emails(owner)).length, told + 1, "a copy of its former token is new");
      const old = mintSignInDeviceCookie(owner.tenantId, { now: new Date(Date.now() - DAY) });
      await signIn(owner, { ...stranger, deviceCookie: old });
      assert.equal((await emails(owner)).length, told + 2, "the stranger's browser is new again");
    });

    it("records no asking browser that no sign-in recorded", async () => {
      const owner = await seedOwner();
      await signIn(owner);
      await signOutEverywhere(await ownerSession(owner), testBrowser());
      assert.deepEqual(await browserRows(owner), []);
    });

    it("leaves a waiting email queued, and the limit counts on", async () => {
      const owner = await seedOwner();
      for (let index = 0; index <= NEW_BROWSER_EMAIL_LIMIT; index += 1) await signIn(owner);
      const before = await emails(owner);
      assert.equal(waiting(before).length, 1);

      await signOutEverywhere(await ownerSession(owner), testBrowser());
      await signIn(owner);
      assert.deepEqual(await emails(owner), before);
    });

    it("ends nothing when one of its steps fails", async () => {
      const { owner, session } = await signedInOwner();
      const before = await accessTo(owner);
      await assert.rejects(withoutBrowserTable(() => signOutEverywhere(session, testBrowser())));
      assert.deepEqual(await accessTo(owner), before);
    });

    it("refuses a session that has ended, and ends no other", async () => {
      const { owner, session } = await signedInOwner();
      await pool.query("UPDATE exomem_sessions SET revoked_at = now() WHERE id = $1", [session.id]);
      await assert.rejects(signOutEverywhere(session, testBrowser()), {
        code: "EXOMEM_SESSION_INVALID",
      });
      assert.equal(await liveSessions(owner), 1);
    });
  });
});
