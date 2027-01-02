import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { SIGN_IN_CODE_MAX_ATTEMPTS } from "../../exomem/access-limits";
import { redeemSignInCode } from "../access";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  claimMagicLinkDelivery,
  createMagicAccessToken,
  findExomemSessionByDigest,
  markMagicLinkDeliverySent,
  redeemMagicAccessTokenAtomic,
  type ExomemSql,
} from "../db";
import {
  canonicalNetworkAddress,
  EXOMEM_RATE_LIMITS,
  exomemRateLimitHasRoom,
  takeExomemRateLimit,
} from "../rate-limit";
import { generateExternalToken, signInCodeForTokenDigest, tokenDigest } from "../security";
import { mintSignInDeviceCookie } from "../sign-in-device";
import { signOutEverywhere } from "../sign-out-everywhere";
import { unlockSignInCodes } from "../sign-in-unlock";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { testBrowser } from "./signing-in-browser";

// The sign-in code against real PostgreSQL: the route tests mock the access module, so the
// guarantees that live in SQL (one token behind the code, the attempt cap under a burst, the
// account budget) are proved here. The key is fixed so every code is the same on every run.
process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 7).toString("base64url");

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";
const EMAIL = "owner@example.com";

/** A code try from a network address of its own, so one test's misses never fill another's budget. */
type CodeTry = Omit<Parameters<typeof redeemSignInCode>[0], "network" | "browser"> & {
  network?: string;
  deviceCookie?: string | null;
};
const redeem = ({ deviceCookie = null, ...input }: CodeTry) =>
  redeemSignInCode({ network: randomUUID(), browser: testBrowser({ deviceCookie }), ...input });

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


/** Digests for the second step and the recovery session that a redeem opens for an account with a factor. */
function secondStepDigests() {
  return { pendingDigest: randomBytes(32), recoverySessionDigest: randomBytes(32), recoveryCsrfDigest: randomBytes(32) };
}

describe("sign-in code against real PostgreSQL", { skip: !DATABASE_URL }, () => {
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

  before(async () => {
    const schema = `sign_in_code_${randomUUID().replaceAll("-", "")}`;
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
    await pool.query("TRUNCATE TABLE exomem_rate_limit_buckets");
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, EMAIL]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.end();
  });

  /** An emailed code as the sender leaves it: queued, then marked sent. Returns the token and its code. */
  async function sendLink(options: {
    digestByte: number;
    challenge: string;
    browser?: Buffer;
    device?: Buffer;
  }) {
    const linkDigest = Buffer.alloc(32, options.digestByte);
    const challengeDigest = tokenDigest(options.challenge)!;
    const created = await createMagicAccessToken({
      emailNormalized: EMAIL,
      tokenDigest: linkDigest,
      browserChallengeDigest: challengeDigest,
      startBrowserDigest: options.browser ?? null,
      signInDeviceDigest: options.device ?? null,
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
    const leaseOwner = randomUUID();
    assert.ok(await claimMagicLinkDelivery({ leaseOwner, deliveryId: created.deliveryId }));
    assert.equal(
      await markMagicLinkDeliverySent({ deliveryId: created.deliveryId, leaseOwner }),
      true
    );
    return {
      linkDigest,
      challengeDigest,
      code: signInCodeForTokenDigest(linkDigest),
    };
  }

  function redeemLink(link: { linkDigest: Buffer; challengeDigest: Buffer }) {
    return redeemMagicAccessTokenAtomic({
      recordBrowser: async () => undefined,
      ...secondStepDigests(),
      tokenDigest: link.linkDigest,
      browserChallengeDigest: link.challengeDigest,
      sessionDigest: Buffer.alloc(32, 0xa1),
      csrfDigest: Buffer.alloc(32, 0xa2),
      sessionExpiresAt: new Date(Date.now() + 60_000),
    });
  }

  async function codeAttempts(linkDigest: Buffer): Promise<number | null> {
    const { rows } = await pool.query<{ code_attempts: number | null }>(
      "SELECT code_attempts FROM exomem_access_tokens WHERE token_digest = $1",
      [linkDigest]
    );
    return rows[0]!.code_attempts;
  }

  /** Six-digit codes that are all wrong for `code`. */
  function wrongCodes(code: string, count: number): string[] {
    const wrong: string[] = [];
    for (let guess = 100_000; wrong.length < count; guess += 1) {
      if (String(guess) !== code) wrong.push(String(guess));
    }
    return wrong;
  }

  it("signs in the window that holds the challenge, consumes the token, and the token then redeems nothing", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x11, challenge });
    const outcome = await redeem({ code: link.code, browserChallenge: challenge });
    if (!outcome.ok || outcome.kind !== "sign_in") return assert.fail("the owner's code signs in");
    assert.equal(outcome.session.tenantId, TENANT);
    const session = await findExomemSessionByDigest(outcome.session.sessionDigest);
    assert.equal(session?.userId, USER);
    assert.equal(session?.tenantId, TENANT);
    const row = await pool.query<{ consumed: boolean }>(
      "SELECT consumed_at IS NOT NULL AS consumed FROM exomem_access_tokens WHERE token_digest = $1",
      [link.linkDigest]
    );
    assert.equal(row.rows[0]?.consumed, true);
    assert.equal(await redeemLink(link), null, "the token is spent with the code");
  });

  it("records the window's time zone, email scheme and theme on the account", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x1a, challenge });
    const outcome = await redeem({
      code: link.code,
      browserChallenge: challenge,
      timeZone: "Europe/Helsinki",
      emailScheme: "dark",
      themeChoice: "auto",
    });
    assert.equal(outcome.ok, true);
    const tenant = await pool.query<{
      time_zone: string | null;
      email_scheme: string | null;
      theme_choice: string | null;
    }>("SELECT time_zone, email_scheme, theme_choice FROM exomem_tenants WHERE id = $1", [TENANT]);
    assert.deepEqual(tenant.rows[0], {
      time_zone: "Europe/Helsinki",
      email_scheme: "dark",
      theme_choice: "auto",
    });
  });

  it("refuses the right code from another browser challenge", async () => {
    const link = await sendLink({ digestByte: 0x12, challenge: generateExternalToken() });
    const outcome = await redeem({
      code: link.code,
      browserChallenge: generateExternalToken(),
    });
    assert.deepEqual(outcome, { ok: false, stage: "no_live_link" });
    assert.equal(
      await codeAttempts(link.linkDigest),
      null,
      "a stranger's try is not counted on the token"
    );
    assert.ok(await redeemLink(link), "the owner's token stays unspent");
  });

  it("caps 20 parallel wrong codes at five tries, then refuses even the right code", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x13, challenge });
    const outcomes = await Promise.all(
      wrongCodes(link.code, 20).map((code) => redeem({ code, browserChallenge: challenge }))
    );
    assert.equal(outcomes.filter((outcome) => outcome.ok).length, 0);
    assert.equal(
      outcomes.filter((outcome) => !outcome.ok && outcome.stage === "mismatch").length,
      SIGN_IN_CODE_MAX_ATTEMPTS
    );
    assert.equal(await codeAttempts(link.linkDigest), SIGN_IN_CODE_MAX_ATTEMPTS);
    assert.deepEqual(await redeem({ code: link.code, browserChallenge: challenge }), {
      ok: false,
      stage: "no_live_link",
    });
    assert.ok(await redeemLink(link), "the capped tries leave the token unspent");
  });

  // Catches a budget read in one statement and taken in another: a stranger with several live
  // codes and one parallel burst would compare far more wrong codes than the account allows.
  it("never compares more wrong codes than the account's budget, across ten live codes tried at once", async () => {
    const challenges = Array.from({ length: 10 }, () => generateExternalToken());
    const links: Awaited<ReturnType<typeof sendLink>>[] = [];
    for (const [index, challenge] of challenges.entries()) {
      links.push(await sendLink({ digestByte: 0x50 + index, challenge }));
    }
    const tries = challenges.flatMap((challenge, index) =>
      wrongCodes(links[index]!.code, SIGN_IN_CODE_MAX_ATTEMPTS).map((code) => ({
        code,
        browserChallenge: challenge,
      }))
    );
    const outcomes = await Promise.all(tries.map((attempt) => redeem(attempt)));
    const limit = EXOMEM_RATE_LIMITS.signInCodeFailureAccount.limit;
    assert.equal(
      outcomes.filter((outcome) => !outcome.ok && outcome.stage === "mismatch").length,
      limit
    );
    assert.equal(
      outcomes.filter((outcome) => !outcome.ok && outcome.stage === "budget").length,
      tries.length - limit
    );
    // A right code from any of them is refused now, and gives back nothing it did not take.
    assert.deepEqual(await redeem({ code: links[9]!.code, browserChallenge: challenges[9]! }), {
      ok: false,
      stage: "budget",
    });
  });

  it("refuses the right code once the account's failure budget is spent, and leaves the token unspent", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x14, challenge });
    const rule = EXOMEM_RATE_LIMITS.signInCodeFailureAccount;
    for (let taken = 0; taken < rule.limit; taken += 1) {
      assert.equal(await takeExomemRateLimit(rule, TENANT), true);
    }
    assert.equal(await exomemRateLimitHasRoom(rule, TENANT), false);
    assert.deepEqual(await redeem({ code: link.code, browserChallenge: challenge }), {
      ok: false,
      stage: "budget",
    });
    assert.equal(await codeAttempts(link.linkDigest), null, "a refused budget counts no try");
    assert.ok(await redeemLink(link), "a refused budget leaves the token unspent");
  });

  it("signs in a browser that signed in before while strangers hold the account and its network address shut, and its misses spend only its own budget", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x1b, challenge });
    const network = "198.51.100.77";
    const ceiling = EXOMEM_RATE_LIMITS.signInCodeFailureAccount;
    const networkRule = EXOMEM_RATE_LIMITS.signInCodeFailureNetwork;
    for (let taken = 0; taken < ceiling.limit; taken += 1)
      await takeExomemRateLimit(ceiling, TENANT);
    for (let taken = 0; taken < networkRule.limit; taken += 1) {
      await takeExomemRateLimit(networkRule, network);
    }
    // No cookie, another account's cookie and a forged one are all an unknown browser.
    const deviceCookie = mintSignInDeviceCookie(TENANT);
    const forged = `${deviceCookie.slice(0, -1)}${deviceCookie.endsWith("A") ? "B" : "A"}`;
    for (const cookie of [null, mintSignInDeviceCookie(USER), forged]) {
      assert.deepEqual(
        await redeem({
          code: link.code,
          browserChallenge: challenge,
          network,
          deviceCookie: cookie,
        }),
        { ok: false, stage: "budget" }
      );
    }

    const [typo] = wrongCodes(link.code, 1);
    assert.deepEqual(
      await redeem({ code: typo!, browserChallenge: challenge, network, deviceCookie }),
      { ok: false, stage: "mismatch" }
    );
    const { rows } = await pool.query<{ scope: string; admitted_count: number }>(
      "SELECT scope, admitted_count FROM exomem_rate_limit_buckets ORDER BY scope"
    );
    assert.deepEqual(
      rows.map((row) => [row.scope, row.admitted_count]),
      [
        [ceiling.scope, ceiling.limit],
        [EXOMEM_RATE_LIMITS.signInCodeFailureDevice.scope, 1],
        [networkRule.scope, networkRule.limit],
      ],
      "the miss took one unit of the browser's own budget and nothing from the others"
    );
    assert.equal(
      (await redeem({ code: link.code, browserChallenge: challenge, network, deviceCookie })).ok,
      true
    );
  });

  it("counts a known browser that spent its own budget as unknown, and the operator's unlock clears every budget that holds its sign-in shut", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x18, challenge });
    const network = "198.51.100.78";
    const deviceCookie = mintSignInDeviceCookie(TENANT);
    const [typo] = wrongCodes(link.code, 1);
    const deviceRule = EXOMEM_RATE_LIMITS.signInCodeFailureDevice;
    const deviceKey = `${TENANT} ${deviceCookie.split(".")[2]}`;
    for (let taken = 0; taken < deviceRule.limit; taken += 1) {
      await takeExomemRateLimit(deviceRule, deviceKey);
    }
    // Its next miss spends the account's and the network address's budgets instead.
    assert.deepEqual(
      await redeem({ code: typo!, browserChallenge: challenge, network, deviceCookie }),
      { ok: false, stage: "mismatch" }
    );
    for (const [rule, key] of [
      [EXOMEM_RATE_LIMITS.signInCodeFailureAccount, TENANT],
      [EXOMEM_RATE_LIMITS.signInCodeFailureNetwork, network],
    ] as const) {
      while (await exomemRateLimitHasRoom(rule, key)) await takeExomemRateLimit(rule, key);
    }
    assert.deepEqual(
      await redeem({ code: link.code, browserChallenge: challenge, network, deviceCookie }),
      { ok: false, stage: "budget" }
    );

    // A stranger also spent the address's start budget, so no new code could be asked for.
    const start = EXOMEM_RATE_LIMITS.startEmail;
    while (await exomemRateLimitHasRoom(start, EMAIL)) await takeExomemRateLimit(start, EMAIL);
    assert.deepEqual(await unlockSignInCodes({ email: EMAIL, networkAddress: network }), {
      spent: ["startEmail", "signInCodeFailureAccount", "signInCodeFailureNetwork"],
      account: true,
    });
    assert.equal(await exomemRateLimitHasRoom(start, EMAIL), true);
    assert.equal(
      (await redeem({ code: link.code, browserChallenge: challenge, network, deviceCookie })).ok,
      true
    );
  });

  // Catches an unlock answer that names a budget the person's own request only touched, which
  // would hide that the refusal has another cause.
  it("names no budget for a person's own single start request and miss", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x1d, challenge });
    const network = "198.51.100.80";
    await takeExomemRateLimit(EXOMEM_RATE_LIMITS.startEmail, EMAIL);
    const [typo] = wrongCodes(link.code, 1);
    await redeem({ code: typo!, browserChallenge: challenge, network });
    assert.deepEqual(await unlockSignInCodes({ email: EMAIL, networkAddress: network }), {
      spent: [],
      account: true,
    });
  });

  // Catches an unlock that names the address in another text form than the start route's key,
  // reports success and leaves the network's start budget spent.
  it("clears the start budget of a network address whatever its IPv6 spelling", async () => {
    const start = EXOMEM_RATE_LIMITS.startIp;
    const keyed = canonicalNetworkAddress("2001:db8::7");
    while (await exomemRateLimitHasRoom(start, keyed)) await takeExomemRateLimit(start, keyed);
    assert.deepEqual(
      (await unlockSignInCodes({ email: EMAIL, networkAddress: "2001:DB8:0:0:0:0:0:7" })).spent,
      ["startIp"]
    );
    assert.equal(await exomemRateLimitHasRoom(start, keyed), true);
  });

  it("refuses the right code once the network address's budget is spent, and counts no try", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x1c, challenge });
    const network = "198.51.100.79";
    const rule = EXOMEM_RATE_LIMITS.signInCodeFailureNetwork;
    for (let taken = 0; taken < rule.limit; taken += 1) await takeExomemRateLimit(rule, network);
    assert.deepEqual(await redeem({ code: link.code, browserChallenge: challenge, network }), {
      ok: false,
      stage: "budget",
    });
    assert.equal(await codeAttempts(link.linkDigest), null, "a refused budget counts no try");
    // Another network address is not held back.
    assert.equal((await redeem({ code: link.code, browserChallenge: challenge })).ok, true);
  });

  it("refuses the right code once its token has expired, and counts no try", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x19, challenge });
    // The code was sent 20 minutes ago and lived for 15, as a person who comes back late finds it.
    await pool.query(
      `UPDATE exomem_access_tokens
       SET created_at = now() - interval '20 minutes', expires_at = now() - interval '5 minutes'
       WHERE token_digest = $1`,
      [link.linkDigest]
    );
    assert.deepEqual(await redeem({ code: link.code, browserChallenge: challenge }), {
      ok: false,
      stage: "no_live_link",
    });
    assert.equal(await codeAttempts(link.linkDigest), null);
  });

  it("refuses the code of a token that was already used", async () => {
    const challenge = generateExternalToken();
    const link = await sendLink({ digestByte: 0x15, challenge });
    assert.ok(await redeemLink(link));
    assert.deepEqual(await redeem({ code: link.code, browserChallenge: challenge }), {
      ok: false,
      stage: "no_live_link",
    });
  });

  // Catches a same-browser test keyed on the challenge, which every request mints anew.
  it("replaces the earlier code of the same browser when it asks again with a new challenge", async () => {
    const browser = Buffer.alloc(32, 0xb1);
    const earlierChallenge = generateExternalToken();
    const earlier = await sendLink({ digestByte: 0x16, challenge: earlierChallenge, browser });
    const laterChallenge = generateExternalToken();
    const later = await sendLink({ digestByte: 0x17, challenge: laterChallenge, browser });
    assert.deepEqual(await redeem({ code: earlier.code, browserChallenge: earlierChallenge }), {
      ok: false,
      stage: "no_live_link",
    });
    assert.equal((await redeem({ code: later.code, browserChallenge: laterChallenge })).ok, true);
  });

  // Catches the start path's lockout: a stranger's request for the address used to void the
  // owner's live code in their own browser, known to the account or not.
  it("keeps every other browser's code through a stranger's requests", async () => {
    const knownChallenge = generateExternalToken();
    const known = await sendLink({
      digestByte: 0x30,
      challenge: knownChallenge,
      device: Buffer.alloc(32, 0xd1),
    });
    const newChallenge = generateExternalToken();
    const newBrowser = await sendLink({ digestByte: 0x31, challenge: newChallenge });
    for (let index = 0; index < 4; index += 1) {
      await sendLink({ digestByte: 0x32 + index, challenge: generateExternalToken() });
    }
    assert.equal(
      (await redeem({ code: newBrowser.code, browserChallenge: newChallenge })).ok,
      true
    );
    assert.equal((await redeem({ code: known.code, browserChallenge: knownChallenge })).ok, true);
  });

  it("replaces a known browser's earlier code when that browser asks again with a new challenge", async () => {
    const device = Buffer.alloc(32, 0xd2);
    const firstChallenge = generateExternalToken();
    const first = await sendLink({ digestByte: 0x40, challenge: firstChallenge, device });
    const secondChallenge = generateExternalToken();
    await sendLink({ digestByte: 0x41, challenge: secondChallenge, device });
    assert.deepEqual(await redeem({ code: first.code, browserChallenge: firstChallenge }), {
      ok: false,
      stage: "no_live_link",
    });
  });

  describe("sign out everywhere", () => {
    async function signedIn() {
      const digest = randomBytes(32);
      await pool.query(
        `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
         VALUES ($1, $2, $3, $4, now() + interval '1 hour', now(), ARRAY['email_code'])`,
        [USER, TENANT, digest, randomBytes(32)]
      );
      const session = await findExomemSessionByDigest(digest);
      assert.ok(session);
      return session;
    }

    async function liveSessions(): Promise<number> {
      const { rows } = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM exomem_sessions WHERE revoked_at IS NULL"
      );
      return rows[0]!.n;
    }

    it("makes a code that was sent before it worthless", async () => {
      const challenge = generateExternalToken();
      const link = await sendLink({ digestByte: 0x60, challenge });
      await signOutEverywhere(await signedIn(), testBrowser());
      assert.equal((await redeem({ code: link.code, browserChallenge: challenge })).ok, false);
      assert.equal(await liveSessions(), 0);
    });

    // Catches an end of sessions that reads them before it holds the account: a code that is
    // redeemed in between would leave its session alive.
    for (const first of ["the code", "the sign-out"] as const) {
      it(`leaves no session when a code is redeemed at the same moment, with ${first} first`, async () => {
        const challenge = generateExternalToken();
        const link = await sendLink({ digestByte: 0x61, challenge });
        const session = await signedIn();
        const holder = await pool.connect();
        const running: Promise<unknown>[] = [];
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT 1 FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
          const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          const holderPid = rows[0]!.pid;
          const queued = async (count: number) => {
            for (let waited = 0; ; waited += 20) {
              const blocked = await pool.query<{ n: number }>(
                `WITH RECURSIVE blocked(pid) AS (
                   SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
                   UNION
                   SELECT activity.pid FROM pg_stat_activity AS activity
                   JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
                 )
                 SELECT count(*)::int AS n FROM blocked`,
                [holderPid]
              );
              if (blocked.rows[0]!.n === count) return;
              assert.ok(waited < 10_000, `${count} wait for the account`);
              await new Promise((done) => setTimeout(done, 20));
            }
          };
          const code: { ok?: boolean } = {};
          const redeemIt = async () => {
            code.ok = (await redeem({ code: link.code, browserChallenge: challenge })).ok;
          };
          const signOut = () => signOutEverywhere(session, testBrowser());
          for (const step of first === "the code" ? [redeemIt, signOut] : [signOut, redeemIt]) {
            running.push(step());
            await queued(running.length);
          }
          await holder.query("COMMIT");
          await Promise.all(running);

          assert.equal(code.ok, first === "the code");
          assert.equal(await liveSessions(), 0);
        } finally {
          // Closing the connection frees whatever still waits.
          holder.release(true);
          await Promise.allSettled(running);
        }
      });
    }
  });
});
