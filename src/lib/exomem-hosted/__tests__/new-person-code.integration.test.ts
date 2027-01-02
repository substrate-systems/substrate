import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { SIGN_IN_CODE_MAX_ATTEMPTS } from "../../exomem/access-limits";
import { redeemSignInCode } from "../access";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { drainExomemEmailOutbox } from "../email-outbox";
import { admitInviteForBrowser } from "../invite-redemption";
import type { OAuthContinuation } from "../oauth-continuity";
import {
  EXOMEM_RATE_LIMITS,
  exomemRateLimitHasRoom,
  normalizedEmailRateLimitKey,
  takeExomemRateLimit,
} from "../rate-limit";
import {
  generateExternalToken,
  signInCodeForTokenDigest,
  tokenDigest,
  type EmailedCodePurpose,
} from "../security";
import { startSelfServeAtomic } from "../self-serve-admission";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { testBrowser } from "./signing-in-browser";

// The code in a new person's start or invitation email, against real PostgreSQL. The emails are
// sent by the real outbox, so each test reads the code from the email text the person would read
// and proves the code route accepts that value. Each guarantee that lives in SQL (the browser
// binding, the try cap under a burst, the email address budget, the reset on a new token) is proved here;
// the route's uniform answer is proved by the route's own tests.
const KEY = Buffer.alloc(32, 9).toString("base64url");
const CLOUD_ENV = {
  EXOMEM_CONTROL_PLANE_KEY: KEY,
  EXOMEM_PUBLIC_BASE_URL: "https://substratesystems.io",
  EXOMEM_CLOUD_MCP_URL: "https://cloud.example.test/mcp/v1",
  EXOMEM_CLOUD_MCP_PATH: "/api/exomem/cloud/mcp/v1",
  // Every test starts a person; the hourly pace would put the later ones on the waitlist.
  EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR: "1000",
};
const priorEnv: Record<string, string | undefined> = {};

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const PUBLIC_BASE_URL = CLOUD_ENV.EXOMEM_PUBLIC_BASE_URL;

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

describe("a new person's code against real PostgreSQL", { skip: !DATABASE_URL }, () => {
  let pool: Pool;
  let schema: string;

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
    for (const [name, value] of Object.entries(CLOUD_ENV)) {
      priorEnv[name] = process.env[name];
      process.env[name] = value;
    }
    schema = `new_person_code_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(DATABASE_URL!);
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.end();
    const scoped = new URL(DATABASE_URL!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    pool = new Pool({ connectionString: scoped.toString(), max: 12 });
    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(interactiveTransaction);
    await pool.query(
      "INSERT INTO exomem_cloud_capacity (node, cell_slots, observed_at) VALUES ('node-code', 500, now())"
    );
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.end();
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    for (const [name, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // Every test uses email addresses of its own, so no test reads another's rows or budget.
  const newAddress = () => `person-${randomUUID()}@example.test`;
  const browser = () => generateExternalToken();

  /** A person asks to start from a browser, as the start route does after its answer. */
  function askToStart(email: string, challenge: string, browserKey?: Buffer) {
    return startSelfServeAtomic({
      emailNormalized: email,
      timeZone: null,
      mode: "open",
      browserChallengeDigest: tokenDigest(challenge)!,
      startBrowserDigest: browserKey ?? null,
    });
  }

  /** Every email the outbox sends now, as the person would read it. */
  async function sentTo(email: string): Promise<{ subject: string; text: string }[]> {
    const sent: { to: string; subject: string; text: string }[] = [];
    for (let tick = 0; tick < 5; tick += 1) {
      const before = sent.length;
      await drainExomemEmailOutbox(
        {},
        {
          publicBaseUrl: PUBLIC_BASE_URL,
          sendEmail: async (message) => {
            sent.push({ to: message.to, subject: message.subject, text: message.textContent });
            return { success: true };
          },
        }
      );
      if (sent.length === before) break;
    }
    return sent.filter((message) => message.to === email);
  }

  /** The code that an email carries, read from its text. It carries no link. */
  function readCode(text: string): string {
    // The six-digit format is a fixed shape of our own template's code line.
    const code = /Your code: (\d{6})/.exec(text)?.[1];
    assert.ok(code, "the email carries a code");
    assert.doesNotMatch(text, /\/exomem\/invite#/, "the email carries no link");
    return code;
  }

  /** The digest of the newest live invitation for an address, which its code redeems. */
  async function liveInviteDigest(email: string): Promise<Buffer> {
    const { rows } = await pool.query<{ token_digest: Buffer }>(
      `SELECT token_digest FROM exomem_invites
       WHERE email_normalized = $1 AND consumed_at IS NULL AND revoked_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [email]
    );
    return Buffer.from(rows[0]!.token_digest);
  }

  async function startEmail(email: string, challenge: string) {
    await askToStart(email, challenge);
    const [message] = await sentTo(email);
    assert.ok(message);
    return {
      code: readCode(message.text),
      digest: await liveInviteDigest(email),
      subject: message.subject,
    };
  }

  /** An operator's invitation, delivered, as `issueOperatorInvite` leaves it. */
  async function operatorInvitation(
    email: string,
    source: "complimentary" | "paddle" = "paddle"
  ): Promise<Buffer> {
    const digest = randomBytes(32);
    await pool.query(
      `INSERT INTO exomem_invites (
         token_digest, email_normalized, entitlement_source, entitlement_capabilities,
         entitlement_limits, created_by_principal_digest, expires_at, delivery_state
       ) VALUES ($1, $2, $3, '["capture","recall"]'::jsonb, '{}'::jsonb, $4,
                 now() + interval '7 days', 'sent')`,
      [digest, email, source, randomBytes(32)]
    );
    return digest;
  }

  /** The tries spent on the newest code issued for an address. */
  async function codeAttempts(email: string): Promise<number> {
    const { rows } = await pool.query<{ code_attempts: number }>(
      `SELECT code.code_attempts FROM exomem_invite_codes AS code
       JOIN exomem_invites AS invite ON invite.id = code.invite_id
       WHERE invite.email_normalized = $1
       ORDER BY code.created_at DESC LIMIT 1`,
      [email]
    );
    return rows[0]!.code_attempts;
  }

  function wrongCodes(code: string, count: number): string[] {
    const wrong: string[] = [];
    for (let guess = 100_000; wrong.length < count; guess += 1) {
      if (String(guess) !== code) wrong.push(String(guess));
    }
    return wrong;
  }

  /** Admits an invitation with no app request, as the code route does for a window without one. */
  function admit(inviteDigest: Buffer) {
    return admitInviteForBrowser({
      inviteDigest,
      oauth: null,
      options: { browser: testBrowser() },
    });
  }

  it("signs in the browser that asked, with the code of its start email, and spends the token", async () => {
    const email = newAddress();
    const challenge = browser();
    const mail = await startEmail(email, challenge);
    assert.equal(mail.subject, `${mail.code} is your Evermatter code`);

    const outcome = await redeem({ code: mail.code, browserChallenge: challenge });

    assert.equal(outcome.ok && outcome.kind, "invite");
    assert.ok(outcome.ok && outcome.kind === "invite");
    assert.deepEqual(outcome.inviteDigest, mail.digest);
    const admitted = await admit(outcome.inviteDigest);
    assert.ok(admitted, "the invitation is admitted");
    assert.equal(
      (await pool.query("SELECT 1 FROM exomem_tenants WHERE id = $1", [admitted.tenantId]))
        .rowCount,
      1
    );
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM exomem_recorded_browsers WHERE tenant_id = $1) AS browsers,
              (SELECT count(*)::int FROM exomem_email_outbox
               WHERE tenant_id = $1 AND kind = 'new_browser_sign_in') AS emails`,
      [admitted.tenantId]
    );
    assert.deepEqual(rows, [{ browsers: 1, emails: 0 }], "a new account knows its first browser");
    assert.equal(await admit(outcome.inviteDigest), null, "the token is spent with the code");
  });

  it("refuses the right code from another browser, and counts nothing against the token", async () => {
    const email = newAddress();
    const mail = await startEmail(email, browser());

    const outcome = await redeem({ code: mail.code, browserChallenge: browser() });

    assert.deepEqual(outcome, { ok: false, stage: "no_live_link" });
    assert.equal(await codeAttempts(email), 0, "a stranger's try is not counted");
    assert.ok(await admit(mail.digest), "the token stays unspent");
  });

  it("carries the code of an operator's invitation when its holder asks to start", async () => {
    const email = newAddress();
    const challenge = browser();
    await operatorInvitation(email);

    const mail = await startEmail(email, challenge);
    const outcome = await redeem({ code: mail.code, browserChallenge: challenge });

    assert.equal(mail.subject, `${mail.code} is your Evermatter code`);
    assert.ok(outcome.ok && outcome.kind === "invite");
    assert.deepEqual(outcome.inviteDigest, mail.digest);
  });

  it("keeps each purpose's code apart for the same token", async () => {
    const challenge = browser();
    const email = newAddress();
    await operatorInvitation(email);
    const mail = await startEmail(email, challenge);
    const digest = mail.digest;
    const others: EmailedCodePurpose[] = ["start", "sign_in"];

    for (const purpose of others) {
      const code = signInCodeForTokenDigest(digest, purpose);
      assert.notEqual(code, mail.code);
      assert.deepEqual(await redeem({ code, browserChallenge: challenge }), {
        ok: false,
        stage: "mismatch",
      });
    }
    const outcome = await redeem({ code: mail.code, browserChallenge: challenge });
    assert.ok(outcome.ok, "the invitation's own code still works");
  });

  it("keeps the invitation email's link working after a stranger asks to start for the address", async () => {
    const email = newAddress();
    const linkDigest = await operatorInvitation(email);

    // A stranger's browser asks to start: the invited address gets a code only that browser can use.
    await askToStart(email, browser());
    await sentTo(email);

    assert.deepEqual(await liveInviteDigest(email), linkDigest, "the invitation keeps its token");
    assert.ok(await admit(linkDigest), "the link in the invitation email still opens it");
  });

  it("caps 20 parallel wrong codes at five tries, then refuses even the right code", async () => {
    const email = newAddress();
    const challenge = browser();
    const mail = await startEmail(email, challenge);

    const outcomes = await Promise.all(
      wrongCodes(mail.code, 20).map((code) => redeem({ code, browserChallenge: challenge }))
    );

    assert.equal(outcomes.filter((outcome) => outcome.ok).length, 0);
    assert.equal(
      outcomes.filter((outcome) => !outcome.ok && outcome.stage === "mismatch").length,
      SIGN_IN_CODE_MAX_ATTEMPTS
    );
    assert.equal(await codeAttempts(email), SIGN_IN_CODE_MAX_ATTEMPTS);
    assert.deepEqual(await redeem({ code: mail.code, browserChallenge: challenge }), {
      ok: false,
      stage: "no_live_link",
    });
    assert.ok(await admit(mail.digest), "the capped tries leave the token unspent");
  });

  it("refuses the right code once the email address's daily failure budget is spent, and leaves the token unspent", async () => {
    const email = newAddress();
    const challenge = browser();
    const mail = await startEmail(email, challenge);
    const rule = EXOMEM_RATE_LIMITS.signInCodeFailureEmail;
    for (let taken = 0; taken < rule.limit; taken += 1) {
      assert.equal(await takeExomemRateLimit(rule, normalizedEmailRateLimitKey(email)), true);
    }
    assert.equal(await exomemRateLimitHasRoom(rule, normalizedEmailRateLimitKey(email)), false);

    assert.deepEqual(await redeem({ code: mail.code, browserChallenge: challenge }), {
      ok: false,
      stage: "budget",
    });
    assert.equal(await codeAttempts(email), 0, "a refused budget counts no try");
    assert.ok(await admit(mail.digest), "a refused budget leaves the token unspent");

    // The budget is the email address's own: another person is not held back.
    const otherChallenge = browser();
    const other = await startEmail(newAddress(), otherChallenge);
    assert.ok((await redeem({ code: other.code, browserChallenge: otherChallenge })).ok);
  });

  it("refuses the right code once the network address's hourly failure budget is spent, and leaves the token unspent", async () => {
    const email = newAddress();
    const challenge = browser();
    const mail = await startEmail(email, challenge);
    const network = `net-${randomUUID()}`;
    const rule = EXOMEM_RATE_LIMITS.signInCodeFailureNetwork;
    for (let taken = 0; taken < rule.limit; taken += 1) {
      assert.equal(await takeExomemRateLimit(rule, network), true);
    }

    assert.deepEqual(await redeem({ code: mail.code, browserChallenge: challenge, network }), {
      ok: false,
      stage: "budget",
    });
    assert.equal(await codeAttempts(email), 0, "a refused budget counts no try");
    assert.ok(await admit(mail.digest), "a refused budget leaves the token unspent");

    // The budget is the network address's own: the same code from another one is accepted.
    const otherChallenge = browser();
    const other = await startEmail(newAddress(), otherChallenge);
    assert.ok((await redeem({ code: other.code, browserChallenge: otherChallenge })).ok);
  });

  it("takes a miss from both budgets and never a right code", async () => {
    const email = newAddress();
    const challenge = browser();
    const mail = await startEmail(email, challenge);
    const network = `net-${randomUUID()}`;
    const rows = async (rule: { scope: string }) =>
      (
        await pool.query<{ count: number }>(
          "SELECT COALESCE(sum(admitted_count), 0)::int AS count FROM exomem_rate_limit_buckets WHERE scope = $1",
          [rule.scope]
        )
      ).rows[0]!.count;
    const emailBefore = await rows(EXOMEM_RATE_LIMITS.signInCodeFailureEmail);
    const networkBefore = await rows(EXOMEM_RATE_LIMITS.signInCodeFailureNetwork);

    await redeem({ code: wrongCodes(mail.code, 1)[0]!, browserChallenge: challenge, network });
    assert.equal(await rows(EXOMEM_RATE_LIMITS.signInCodeFailureEmail), emailBefore + 1);
    assert.equal(await rows(EXOMEM_RATE_LIMITS.signInCodeFailureNetwork), networkBefore + 1);
    await redeem({ code: mail.code, browserChallenge: challenge, network });
    assert.equal(await rows(EXOMEM_RATE_LIMITS.signInCodeFailureEmail), emailBefore + 1);
    assert.equal(
      await rows(EXOMEM_RATE_LIMITS.signInCodeFailureNetwork),
      networkBefore + 1,
      "a right code takes nothing"
    );
  });

  // Catches a stranger's repeat request taking the invitee's code from the invitee's own browser.
  it("lets a repeat request's browser use the code too, to its deadline, keeps it in the first browser, and shares the tries", async () => {
    const email = newAddress();
    const first = browser();
    const second = browser();
    await operatorInvitation(email);
    const mail = await startEmail(email, first);
    for (const code of wrongCodes(mail.code, 2)) {
      await redeem({ code, browserChallenge: first });
    }
    // The first request was ten minutes ago: its code had five minutes left.
    await pool.query(
      `UPDATE exomem_invite_codes SET expires_at = now() + interval '5 minutes'
       WHERE invite_id IN (SELECT id FROM exomem_invites WHERE email_normalized = $1)`,
      [email]
    );

    await askToStart(email, second);

    assert.equal((await sentTo(email)).length, 0, "a repeat inside the window sends no new email");
    const [miss] = wrongCodes(mail.code, 1);
    await redeem({ code: miss!, browserChallenge: second });
    assert.equal(await codeAttempts(email), 3, "the second browser's try counts on the same code");
    // The page of the repeat request counts 15 minutes from its answer; the code now ends then too.
    const { rows } = await pool.query<{ left: number }>(
      `SELECT extract(epoch FROM code.expires_at - now())::int AS left
       FROM exomem_invite_codes AS code JOIN exomem_invites AS invite ON invite.id = code.invite_id
       WHERE invite.email_normalized = $1`,
      [email]
    );
    assert.ok(rows[0]!.left > 14 * 60, "the code ends with the new browser's challenge");
    assert.ok((await redeem({ code: mail.code, browserChallenge: first })).ok);
  });

  it("gives a later request a new code with all its tries, and leaves the invitation's token alone", async () => {
    const email = newAddress();
    const first = browser();
    await operatorInvitation(email);
    const earlier = await startEmail(email, first);
    for (const code of wrongCodes(earlier.code, SIGN_IN_CODE_MAX_ATTEMPTS)) {
      await redeem({ code, browserChallenge: first });
    }
    assert.equal(await codeAttempts(email), SIGN_IN_CODE_MAX_ATTEMPTS);
    // The reply window has passed: the next request is answered with a new code.
    await pool.query(
      "UPDATE exomem_email_outbox SET dedupe_key = dedupe_key || ':window-passed' WHERE recipient = $1",
      [email]
    );

    const second = browser();
    const later = await startEmail(email, second);

    assert.deepEqual(later.digest, earlier.digest, "the invitation keeps its own token");
    assert.equal(await codeAttempts(email), 0, "the new code has all its tries");
    assert.deepEqual(await redeem({ code: earlier.code, browserChallenge: first }), {
      ok: false,
      stage: "no_live_link",
    });
    assert.ok((await redeem({ code: later.code, browserChallenge: second })).ok);
  });

  // Catches a replaced-email check keyed on the challenge, which each request mints anew: the
  // same browser asking again got two emails, the first with a code it can no longer use.
  it("sends only the newest code's start email when the same browser asks again before the first went out", async () => {
    const email = newAddress();
    const browserKey = randomBytes(32);
    await askToStart(email, browser(), browserKey);
    // The reply window has passed, and the first email is still queued.
    await pool.query(
      "UPDATE exomem_email_outbox SET dedupe_key = dedupe_key || ':window-passed' WHERE recipient = $1",
      [email]
    );
    const second = browser();
    await askToStart(email, second, browserKey);

    const sent = await sentTo(email);
    assert.equal(sent.length, 1);
    const { rows } = await pool.query<{ last_error_code: string | null }>(
      "SELECT last_error_code FROM exomem_email_outbox WHERE recipient = $1 AND state <> 'sent'",
      [email]
    );
    assert.deepEqual(
      rows.map((row) => row.last_error_code),
      ["EMAIL_CODE_REPLACED"]
    );
    assert.ok((await redeem({ code: readCode(sent[0]!.text), browserChallenge: second })).ok);
  });

  describe("inside an app's request", () => {
    /** An app's pending request, with the continuation a window that holds its cookies resolves. */
    async function appRequest() {
      const host = `app-${randomUUID()}.example.test`;
      const redirectUris = [`https://${host}/callback`];
      await pool.query(
        "INSERT INTO exomem_oauth_admitted_cimd_hosts (platform, host) VALUES ('claude', $1)",
        [host]
      );
      const client = await pool.query<{ id: string }>(
        `INSERT INTO exomem_oauth_clients (
           client_id, admission_mode, enabled, redirect_uris, redirect_uris_digest,
           metadata_document_digest, metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at,
           cimd_host, client_platform, oauth_client_config_sha256
         ) VALUES (
           $1, 'cimd', true, $2::jsonb, digest(convert_to($2::jsonb::text, 'utf8'), 'sha256'),
           $3, now(), 3600, now() + interval '1 hour', $4, 'claude', $5
         ) RETURNING id`,
        [
          `https://${host}/client.json`,
          JSON.stringify(redirectUris),
          randomBytes(32),
          host,
          randomBytes(32).toString("hex"),
        ]
      );
      const transactionDigest = randomBytes(32);
      await pool.query(
        `INSERT INTO exomem_oauth_authorization_transactions (
           transaction_digest, client_id, redirect_uri, resource, requested_scopes,
           state_digest, state_envelope, form_nonce_digest, continuation_binding, pkce_challenge, expires_at
         ) VALUES ($1, $2, $3, $4, ARRAY['exomem.read'], $5, '{}'::jsonb, $6, $7, 'challenge',
                   now() + interval '1 hour')`,
        [
          transactionDigest,
          client.rows[0]!.id,
          redirectUris[0],
          CLOUD_ENV.EXOMEM_CLOUD_MCP_URL,
          randomBytes(32),
          randomBytes(32),
          randomBytes(32),
        ]
      );
      const continuation = {
        clientId: `https://${host}/client.json`,
        redirectUri: redirectUris[0]!,
        resource: CLOUD_ENV.EXOMEM_CLOUD_MCP_URL,
        scopes: ["exomem.read"],
        state: "app-state",
      } as unknown as OAuthContinuation;
      return {
        transactionDigest,
        oauth: { transaction: "app-transaction", transactionDigest, continuation },
      };
    }

    async function transactionConsumed(transactionDigest: Buffer): Promise<boolean> {
      const { rows } = await pool.query<{ consumed: boolean }>(
        "SELECT consumed_at IS NOT NULL AS consumed FROM exomem_oauth_authorization_transactions WHERE transaction_digest = $1",
        [transactionDigest]
      );
      return rows[0]!.consumed;
    }

    it("connects the app of a covered invitation, as opening its link in that browser does", async () => {
      const email = newAddress();
      const challenge = browser();
      await operatorInvitation(email, "complimentary");
      const mail = await startEmail(email, challenge);
      const app = await appRequest();

      const outcome = await redeem({ code: mail.code, browserChallenge: challenge });
      assert.ok(outcome.ok && outcome.kind === "invite");
      const admitted = await admitInviteForBrowser({
        inviteDigest: outcome.inviteDigest,
        oauth: app.oauth,
        options: { monthlyUpdateEmail: false, browser: testBrowser() },
      });

      assert.ok(admitted);
      assert.equal(admitted.connected, true);
      const redirect = new URL(admitted.destination);
      assert.equal(redirect.origin + redirect.pathname, app.oauth.continuation.redirectUri);
      assert.ok(redirect.searchParams.get("code"), "the app gets its authorization code");
      assert.equal(redirect.searchParams.get("state"), "app-state");
      assert.equal(await transactionConsumed(app.transactionDigest), true);
    });

    it("continues a paid invitation at the consent page and leaves the app's request open", async () => {
      const email = newAddress();
      const challenge = browser();
      await operatorInvitation(email, "paddle");
      const mail = await startEmail(email, challenge);
      const app = await appRequest();

      const outcome = await redeem({ code: mail.code, browserChallenge: challenge });
      assert.ok(outcome.ok && outcome.kind === "invite");
      const admitted = await admitInviteForBrowser({
        inviteDigest: outcome.inviteDigest,
        oauth: app.oauth,
        options: { monthlyUpdateEmail: false, browser: testBrowser() },
      });

      assert.ok(admitted);
      assert.equal(admitted.connected, false);
      assert.match(admitted.destination, /^\/exomem\/authorize\?confirmation=/);
      assert.equal(await transactionConsumed(app.transactionDigest), false);
    });
  });
});
