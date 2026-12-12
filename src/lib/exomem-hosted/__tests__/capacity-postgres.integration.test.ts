import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { Pool, type PoolClient } from "pg";
import { exomemEmailSchemeQuery } from "@/lib/email-templates/exomem-email";
import { applyMigrations } from "../../../../scripts/migrate";
import { drainMagicLinkDeliveries } from "../access-delivery";
import { redeemCloudInviteAtomic } from "../cloud-admission";
import { getCloudCapacityStatus, lockCloudCapacity } from "../cloud-capacity";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  createInviteRecord,
  executeExomemSql,
  type ExomemSql,
} from "../db";
import {
  clearSettledEmailRecipients,
  dispatchExomemEmail,
  drainExomemEmailOutbox,
  enqueueExomemEmail,
} from "../email-outbox";
import { setOperationalEventSinkForTests } from "../observability";
import { issueOperatorInvite } from "../invites";
import {
  EXOMEM_INVITE_CAPABILITIES,
  EXOMEM_INVITE_LIMITS,
  promoteWaitlistedPeople,
  pruneStaleSelfServeRecords,
  startSelfServeAtomic,
} from "../self-serve-admission";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// "Start with your email" against real PostgreSQL: the start route's uniform
// answer, Cloud capacity under concurrency, waitlist order and promotion, the
// Turnstile check, and the email outbox the outcomes are written to.

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
let pool: Pool | undefined;
let schema: string | undefined;

// Cloudflare's documented Turnstile test secrets. The fake siteverify below
// answers for them the way Cloudflare does.
const TURNSTILE_ALWAYS_PASSES = "1x0000000000000000000000000000000AA";
const TURNSTILE_ALWAYS_FAILS = "2x0000000000000000000000000000000AA";
let siteverifyReachable = true;
let siteverifyCalls = 0;
// Every email the fake provider accepted, in the order it arrived.
const providerMail: Array<{
  to: string;
  subject: string;
  htmlContent: string;
  textContent: string;
}> = [];

const FIXED_REQUEST_ID = "00000000-0000-4000-8000-0000000000aa";
const FIXED_CHALLENGE = {
  challengeToken: Buffer.alloc(32, 0x41).toString("base64url"),
  challengeDigest: Buffer.alloc(32, 0x42),
  expiresAt: new Date("2026-10-12T12:15:00.000Z"),
};

const ENV = {
  EXOMEM_CONTROL_PLANE_KEY: randomBytes(32).toString("base64url"),
  EXOMEM_TURNSTILE_SECRET_KEY: TURNSTILE_ALWAYS_PASSES,
  EXOMEM_SELF_SERVE_ADMISSION: undefined,
  EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR: undefined,
  // The mail provider is substituted at its HTTP boundary below. Its client
  // returns a no-op success under NODE_ENV=test, which would hide the request.
  BREVO_API_KEY: "test-provider-key",
  BREVO_SENDER_EMAIL: "sender@example.com",
  NODE_ENV: undefined,
} as Record<string, string | undefined>;
const priorEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    let text = strings[0];
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1]}`;
    }
    const result = await client.query(text, values);
    return { rows: result.rows as Array<Record<string, unknown>>, rowCount: result.rowCount ?? 0 };
  };
}

async function interactiveTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
  const client = await pool!.connect();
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

async function configureCapacity(slots: number): Promise<void> {
  await pool!.query("DELETE FROM exomem_cloud_capacity");
  await pool!.query(
    "INSERT INTO exomem_cloud_capacity (node, cell_slots, observed_at) VALUES ($1, $2, now())",
    [`node-${randomUUID()}`, slots]
  );
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await pool!.query<{ n: number }>(sql, values);
  return Number(rows[0]!.n);
}

function newAddress(label: string): string {
  return `${label}-${randomUUID()}@example.test`;
}

async function outboxKinds(recipient: string): Promise<string[]> {
  const { rows } = await pool!.query<{ kind: string }>(
    "SELECT kind FROM exomem_email_outbox WHERE recipient = $1 ORDER BY kind",
    [recipient]
  );
  return rows.map((row) => row.kind);
}

/** An open operator invitation to an address that has no account; returns its token digest. */
async function inviteAddress(emailNormalized: string): Promise<Buffer> {
  const tokenDigest = randomBytes(32);
  await createInviteRecord({
    tokenDigest,
    emailNormalized,
    entitlementSource: "complimentary",
    capabilities: EXOMEM_INVITE_CAPABILITIES,
    resourceLimits: EXOMEM_INVITE_LIMITS,
    operatorPrincipalDigest: randomBytes(32),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  return tokenDigest;
}

function startRequest(
  body: Record<string, unknown>,
  cookie?: string
): import("next/server").NextRequest {
  return new Request("https://substratesystems.io/api/exomem/access/start", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "substratesystems.io",
      origin: "https://substratesystems.io",
      "x-forwarded-for": "203.0.113.20",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  }) as unknown as import("next/server").NextRequest;
}

describe("Exomem start admission PostgreSQL integration", { skip: !databaseUrl }, () => {
  before(async () => {
    for (const [key, value] of Object.entries(ENV)) {
      priorEnv[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // Siteverify is Cloudflare's; it is substituted here, at the boundary.
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (new URL(String(url)).hostname === "api.brevo.com") {
        const mail = JSON.parse(String(init?.body)) as {
          to: Array<{ email: string }>;
          subject: string;
          htmlContent: string;
          textContent: string;
        };
        providerMail.push({
          to: mail.to[0]!.email,
          subject: mail.subject,
          htmlContent: mail.htmlContent,
          textContent: mail.textContent,
        });
        return Response.json({ messageId: "message-1" }, { status: 201 });
      }
      siteverifyCalls += 1;
      if (!siteverifyReachable) throw new TypeError("fetch failed");
      const { secret } = JSON.parse(String(init?.body)) as { secret: string };
      const passes = secret === TURNSTILE_ALWAYS_PASSES;
      return Response.json({
        success: passes,
        "error-codes": passes ? [] : ["invalid-input-response"],
        hostname: "example.com",
        action: "",
      });
    }) as typeof fetch;

    // Fix public metadata; encrypted cookie values remain random and carry no account outcome.
    const actualHttp = await import("@/lib/exomem-hosted/http");
    const actualSessions = await import("@/lib/exomem-hosted/sessions");
    mock.module("@/lib/exomem-hosted/http", {
      namedExports: { ...actualHttp, newRequestId: () => FIXED_REQUEST_ID },
    });
    mock.module("@/lib/exomem-hosted/sessions", {
      namedExports: { ...actualSessions, mintMagicLinkChallenge: () => FIXED_CHALLENGE },
    });

    schema = `start_admission_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString(), max: 20 });
    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(interactiveTransaction);
  });

  after(async () => {
    mock.reset();
    globalThis.fetch = realFetch;
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    if (pool) await pool.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(async () => {
    siteverifyReachable = true;
    siteverifyCalls = 0;
    providerMail.length = 0;
    process.env.EXOMEM_TURNSTILE_SECRET_KEY = TURNSTILE_ALWAYS_PASSES;
    delete process.env.EXOMEM_SELF_SERVE_ADMISSION;
    delete process.env.EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR;
    // The waitlist row must go before the invite it names (its admitted-pair
    // CHECK refuses the SET NULL), and tokens before the tenants they name.
    await pool!.query("DELETE FROM exomem_email_outbox");
    await pool!.query("DELETE FROM exomem_waitlist_entries");
    await pool!.query("DELETE FROM exomem_access_delivery_outbox");
    await pool!.query("DELETE FROM exomem_access_tokens");
    await pool!.query("DELETE FROM exomem_invites");
    await pool!.query("DELETE FROM exomem_cloud_cells");
    await pool!.query("DELETE FROM exomem_tenants");
    await pool!.query("DELETE FROM exomem_users");
    await pool!.query("DELETE FROM users");
    await pool!.query("DELETE FROM exomem_rate_limit_buckets");
    await pool!.query("DELETE FROM exomem_cloud_capacity");
  });

  it("answers every start outcome with the same bytes, never under the floor", async () => {
    const { POST } = await import("../../../app/api/exomem/access/start/route");
    const owner = newAddress("owner");
    const ownerUser = await pool!.query<{ id: string }>(
      "INSERT INTO exomem_users (email, email_verified_at) VALUES ($1, now()) RETURNING id",
      [owner]
    );
    await pool!.query(
      "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running')",
      [ownerUser.rows[0]!.id]
    );
    const defaultWaitlisted = newAddress("default");
    const admitted = newAddress("admitted");
    const waitlisted = newAddress("waitlisted");
    const queuedWithFreePlace = newAddress("queued");
    const invited = newAddress("invited");
    await configureCapacity(1);

    const answers: Array<{ status: number; body: string; cookies: string; elapsedMs: number }> = [];
    async function ask(email: string): Promise<void> {
      const startedAt = performance.now();
      const response = await POST(
        startRequest({ email, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX", timeZone: "Europe/Paris" })
      );
      answers.push({
        status: response.status,
        body: await response.text(),
        cookies: JSON.stringify(
          response.cookies.getAll().map((cookie) => ({ ...cookie, value: undefined }))
        ),
        elapsedMs: performance.now() - startedAt,
      });
    }

    // The cookie's Expires comes from the wall clock, so the clock is held
    // still across the requests. Timers and the database run for real.
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      await ask(defaultWaitlisted);
      await ask(owner);
      // The default request queued a person; retire that fixture before testing a free place.
      await pool!.query("DELETE FROM exomem_waitlist_entries WHERE email_normalized = $1", [
        defaultWaitlisted,
      ]);
      process.env.EXOMEM_SELF_SERVE_ADMISSION = "open";
      await ask(admitted);
      await ask(waitlisted);
      // A waiting person asking again, and a live link being sent again.
      await ask(waitlisted);
      await ask(admitted);
      // Waitlist mode queues a new address even while a place is free.
      await configureCapacity(5);
      process.env.EXOMEM_SELF_SERVE_ADMISSION = "waitlist";
      await ask(queuedWithFreePlace);
      // An address with an open invitation and no account.
      await inviteAddress(invited);
      await ask(invited);
    } finally {
      mock.timers.reset();
    }

    // Each outcome really happened, so the comparison below is not vacuous.
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_access_tokens WHERE purpose = 'magic_link'"),
      1
    );
    // One outcome email per request, whatever the account state: a person who
    // asks gets mail, never silence.
    assert.deepEqual(await outboxKinds(admitted), ["start", "start"]);
    assert.deepEqual(await outboxKinds(waitlisted), ["waitlist", "waitlist_still_waiting"]);
    assert.deepEqual(await outboxKinds(queuedWithFreePlace), ["waitlist"]);
    assert.deepEqual(await outboxKinds(defaultWaitlisted), ["waitlist"]);
    assert.deepEqual(await outboxKinds(invited), ["invitation_waiting"]);
    for (const address of [waitlisted, queuedWithFreePlace]) {
      assert.equal(
        await count(
          "SELECT count(*) AS n FROM exomem_waitlist_entries WHERE email_normalized = $1 AND admitted_at IS NULL",
          [address]
        ),
        1
      );
    }
    // An invited address gets neither a waitlist place nor a separate start link: its one invitation is re-linked.
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_waitlist_entries WHERE email_normalized = $1", [
        invited,
      ]),
      0
    );
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_invites WHERE email_normalized = $1", [
        invited,
      ]),
      1
    );
    // Every row reached the provider in its request's own turn, not at the minute job.
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_email_outbox WHERE state <> 'sent'"),
      0
    );
    assert.equal(providerMail.length, await count("SELECT count(*) AS n FROM exomem_email_outbox"));

    for (const answer of answers.slice(1)) {
      assert.equal(answer.status, answers[0]!.status);
      assert.equal(answer.body, answers[0]!.body);
      assert.equal(answer.cookies, answers[0]!.cookies);
    }
    assert.equal(answers[0]!.status, 202);
    assert.deepEqual(JSON.parse(answers[0]!.body), {
      success: true,
      status: "if_eligible_email_sent",
      retryAfterSeconds: 60,
      limitedBy: null,
      retryLimited: false,
      requestId: FIXED_REQUEST_ID,
    });
    assert.match(answers[0]!.cookies, /exomem_magic_challenge/);
    for (const answer of answers) assert.ok(answer.elapsedMs >= 600, `${answer.elapsedMs} ms`);
  });

  it("builds a newcomer's email on the light page's scheme and an owner's sign-in email on the reader's", async () => {
    const { POST } = await import("../../../app/api/exomem/access/start/route");
    const owner = newAddress("owner");
    const ownerUser = await pool!.query<{ id: string }>(
      "INSERT INTO exomem_users (email, email_verified_at) VALUES ($1, now()) RETURNING id",
      [owner]
    );
    await pool!.query(
      "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running')",
      [ownerUser.rows[0]!.id]
    );
    const newcomer = newAddress("newcomer");
    process.env.EXOMEM_SELF_SERVE_ADMISSION = "open";
    await configureCapacity(1);
    for (const email of [owner, newcomer]) {
      const response = await POST(
        startRequest({ email, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX", emailScheme: "light" })
      );
      assert.equal(response.status, 202);
    }

    // The newcomer's start link left in its request's own turn; the owner's
    // sign-in link leaves by its outbox at the next job run.
    const sent = new Map(providerMail.map((mail) => [mail.to, mail.htmlContent]));
    await drainMagicLinkDeliveries(
      {},
      {
        sendEmail: async (input: { to: string; htmlContent: string }) => {
          sent.set(input.to, input.htmlContent);
          return { success: true };
        },
      }
    );

    // A light-based email switches to dark in its block. The owner's sign-in email
    // ignores the page: it is dark-based and switches to light where the reader's client says so.
    assert.ok(sent.get(newcomer)?.includes(`@media ${exomemEmailSchemeQuery("dark")}`), newcomer);
    assert.ok(sent.get(owner)?.includes(`@media ${exomemEmailSchemeQuery("light")}`), owner);
  });

  // The sixth request within the hour used to get the same "sent" page as the
  // first, and no email: the person waited for mail that was never coming.
  it("tells an address the limit refused to wait, in the same answer shape, and queues nothing", async () => {
    const { POST } = await import("../../../app/api/exomem/access/start/route");
    await configureCapacity(0);
    const address = newAddress("limited");
    const answers: Array<Record<string, unknown>> = [];
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      for (let request = 0; request < 6; request += 1) {
        const response = await POST(
          startRequest({ email: address, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" })
        );
        assert.equal(response.status, 202);
        answers.push(await response.json());
      }
    } finally {
      mock.timers.reset();
    }

    const refused = answers[5]!;
    for (const answer of answers.slice(0, 5)) {
      assert.equal(answer.retryLimited, false);
      assert.equal(answer.limitedBy, null);
      assert.deepEqual(Object.keys(refused).sort(), Object.keys(answer).sort());
    }
    assert.equal(refused.retryLimited, true);
    assert.equal(refused.limitedBy, "address");
    assert.ok(Number(refused.retryAfterSeconds) > 60, `${refused.retryAfterSeconds}`);
    // The first five asked: one place on the list, one note that they still wait.
    assert.deepEqual(await outboxKinds(address), ["waitlist", "waitlist_still_waiting"]);
  });

  // Fixing a typo with "Use a different email" inside a minute asks again from the same
  // browser. Its limit refuses the second address, which was never emailed: the page must
  // not say that it was.
  it("names the browser limit, and queues nothing, for a second address asked within a minute", async () => {
    const { POST } = await import("../../../app/api/exomem/access/start/route");
    await configureCapacity(0);
    const first = newAddress("typo");
    const second = newAddress("fixed");
    const firstAnswer = await POST(
      startRequest({ email: first, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" })
    );
    assert.equal((await firstAnswer.json()).limitedBy, null);
    const cookie = firstAnswer.cookies
      .getAll()
      .map(({ name, value }) => `${name}=${value}`)
      .join("; ");

    const secondAnswer = await POST(
      startRequest({ email: second, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" }, cookie)
    );
    assert.equal(secondAnswer.status, 202);
    const body = await secondAnswer.json();
    assert.equal(body.limitedBy, "browser");
    assert.equal(body.retryLimited, true);
    assert.ok(
      body.retryAfterSeconds > 0 && body.retryAfterSeconds <= 60,
      `${body.retryAfterSeconds}`
    );
    assert.deepEqual(await outboxKinds(second), []);
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_waitlist_entries WHERE email_normalized = $1", [
        second,
      ]),
      0
    );
  });

  // A fixed 15-minute window: a repeat inside it adds nothing, and the next
  // window answers again, so a person who keeps asking is never left in silence.
  it("answers a waiting or invited person once per 15 minutes, and again in the next window", async () => {
    await configureCapacity(1);
    const waiting = newAddress("waiting");
    const invited = newAddress("invited");
    // The invitation takes the only place, so the waiting address cannot be admitted.
    await inviteAddress(invited);
    const startOf = (emailNormalized: string) =>
      startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized,
        timeZone: null,
        mode: "open",
      });

    // Start on a window edge ahead of the real clock, so the outbox rows' expiry stays after their creation.
    const windowMs = 15 * 60_000;
    const edge = Math.ceil((Date.now() + 60 * 60_000) / windowMs) * windowMs;
    mock.timers.enable({ apis: ["Date"], now: edge });
    try {
      await startOf(waiting);
      for (const minutesLater of [1, 7, 14]) {
        mock.timers.setTime(edge + minutesLater * 60_000);
        await startOf(waiting);
        await startOf(invited);
      }
      assert.deepEqual(await outboxKinds(waiting), ["waitlist", "waitlist_still_waiting"]);
      assert.deepEqual(await outboxKinds(invited), ["invitation_waiting"]);

      mock.timers.setTime(edge + windowMs);
      await startOf(waiting);
      await startOf(invited);
    } finally {
      mock.timers.reset();
    }

    assert.deepEqual(await outboxKinds(waiting), [
      "waitlist",
      "waitlist_still_waiting",
      "waitlist_still_waiting",
    ]);
    assert.deepEqual(await outboxKinds(invited), ["invitation_waiting", "invitation_waiting"]);
  });

  // The request's dispatch and the minute job both reach for the row; the job
  // starting while the dispatch is mid-send must not send it a second time.
  it("sends a queued row once when the request's dispatch and the delivery job reach it together", async () => {
    await configureCapacity(2);
    const person = newAddress("dispatch");
    const { emailId } = await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: person,
      timeZone: null,
      mode: "open",
    });
    assert.ok(emailId);
    const sentTo: string[] = [];
    let finishSlowSend!: () => void;
    const slowSend = async (input: { to: string }) => {
      sentTo.push(input.to);
      await new Promise<void>((resolve) => (finishSlowSend = resolve));
      return { success: true, messageId: "message-1" };
    };
    const jobSend = async (input: { to: string }) => {
      sentTo.push(input.to);
      return { success: true, messageId: "message-2" };
    };

    const dispatching = dispatchExomemEmail(emailId, { sendEmail: slowSend });
    while (sentTo.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const jobWhileSending = await drainExomemEmailOutbox({}, { sendEmail: jobSend });
    finishSlowSend();
    assert.equal(await dispatching, "sent");

    // Once sent, neither path takes the row again.
    const dispatchedAgain = await dispatchExomemEmail(emailId, { sendEmail: jobSend });
    const jobAfter = await drainExomemEmailOutbox({}, { sendEmail: jobSend });
    assert.equal(jobWhileSending.claimed, 0);
    assert.equal(dispatchedAgain, null);
    assert.equal(jobAfter.claimed, 0);
    assert.deepEqual(sentTo, [person]);
  });

  it("sends an invitation-waiting email with a code and its deadline, keeps the invitation's own link working, and cancels one whose invitation was used or revoked first", async () => {
    await configureCapacity(5);
    const open = newAddress("open");
    const used = newAddress("used");
    const revoked = newAddress("revoked");
    const queued: Record<string, string> = {};
    const issuedDigests: Record<string, Buffer> = {};
    for (const address of [open, used, revoked]) {
      issuedDigests[address] = await inviteAddress(address);
      const { outcome, emailId } = await startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized: address,
        timeZone: "Europe/Paris",
        mode: "open",
      });
      assert.equal(outcome, "invitation_waiting");
      queued[address] = emailId!;
    }
    const redeem = (digest: Buffer) =>
      redeemCloudInviteAtomic({
        tokenDigest: digest,
        sessionDigest: randomBytes(32),
        csrfDigest: randomBytes(32),
        sessionExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });
    // The used invitation is redeemed through the link its invitation email carried.
    assert.ok(await redeem(issuedDigests[used]!));
    await pool!.query("UPDATE exomem_invites SET revoked_at = now() WHERE email_normalized = $1", [
      revoked,
    ]);
    const sent: Array<{ to: string; textContent: string }> = [];
    const sendEmail = async (input: { to: string; textContent: string }) => {
      sent.push({ to: input.to, textContent: input.textContent });
      return { success: true, messageId: "message-1" };
    };

    const delivered = {
      open: await dispatchExomemEmail(queued[open]!, { sendEmail }),
      used: await dispatchExomemEmail(queued[used]!, { sendEmail }),
      revoked: await dispatchExomemEmail(queued[revoked]!, { sendEmail }),
    };

    assert.deepEqual(delivered, { open: "sent", used: "cancelled", revoked: "cancelled" });
    assert.deepEqual(
      sent.map((email) => email.to),
      [open]
    );
    const text = sent[0]!.textContent;
    // The email names the day the invitation lapses, in the requester's zone.
    const invite = await pool!.query<{ expires_at: Date }>(
      "SELECT expires_at FROM exomem_invites WHERE email_normalized = $1",
      [open]
    );
    const parisDay = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Paris",
      day: "numeric",
      month: "long",
    }).format(invite.rows[0]!.expires_at);
    assert.ok(text.includes(`stays open until ${parisDay}.`), text);
    assert.match(text, /Your code: \d{6}/);
    assert.match(text, /The code works once, until \d{2}:\d{2}/);
    assert.doesNotMatch(text, /\/exomem\/invite#/);
    // The link in the invitation email still opens the invitation.
    assert.ok(await redeem(issuedDigests[open]!));
  });

  it("answers an invited address with one code email per 15 minutes, and keeps the invitation's token, kind, expiry, entitlement and place", async () => {
    await configureCapacity(2);
    const invited = newAddress("invited");
    await inviteAddress(invited);
    const snapshot = async () =>
      (
        await pool!.query(
          `SELECT id, token_digest, email_normalized::text, kind, entitlement_source,
                  entitlement_capabilities, entitlement_limits, created_at, expires_at,
                  consumed_at, revoked_at
           FROM exomem_invites WHERE email_normalized = $1`,
          [invited]
        )
      ).rows;
    const before = {
      invite: await snapshot(),
      places: await getCloudCapacityStatus(executeExomemSql),
    };
    const startOf = () =>
      startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized: invited,
        timeZone: null,
        mode: "open",
      });

    const windowMs = 15 * 60_000;
    const edge = Math.ceil((Date.now() + 60 * 60_000) / windowMs) * windowMs;
    mock.timers.enable({ apis: ["Date"], now: edge });
    try {
      assert.ok((await startOf()).emailId);
      // A repeat inside the window queues nothing: the window's email and its code stand.
      mock.timers.setTime(edge + 7 * 60_000);
      assert.equal((await startOf()).emailId, null);
      mock.timers.setTime(edge + windowMs);
      assert.ok((await startOf()).emailId);
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual(await outboxKinds(invited), ["invitation_waiting", "invitation_waiting"]);

    const sent: string[] = [];
    await drainExomemEmailOutbox(
      {},
      {
        sendEmail: async (input) => {
          sent.push(input.textContent);
          return { success: true, messageId: "message-1" };
        },
      }
    );

    // Each window's email carries a code of its own, for the browser that asked in that window.
    assert.equal(sent.length, 2);
    for (const text of sent) assert.match(text, /Your code: \d{6}/);
    assert.deepEqual(await snapshot(), before.invite);
    assert.deepEqual(await getCloudCapacityStatus(executeExomemSql), before.places);
  });

  // Settlement locks the outbox row and then the invitation. A request that locked the
  // invitation first would wait for the row while settlement waited for the invitation.
  /**
   * The invitation email is leased and paused at the provider: its token passed the
   * claim's check, and it is the link the person is about to receive.
   */
  async function pauseInvitationSend(invited: string): Promise<{
    id: string;
    emailed: () => string;
    finish: (answer: { success: boolean; status?: number; messageId?: string }) => void;
    sending: Promise<unknown>;
  }> {
    const { inviteId } = await issueOperatorInvite(
      {
        email: invited,
        kind: "standard",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        operatorPrincipalDigest: randomBytes(32),
      },
      { dispatchQueuedEmails: async () => undefined }
    );
    const { rows } = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_email_outbox WHERE dedupe_key = $1",
      [`invite:${inviteId}`]
    );
    let text = "";
    let finish!: (answer: { success: boolean; status?: number; messageId?: string }) => void;
    const sending = dispatchExomemEmail(rows[0]!.id, {
      sendEmail: async (input) => {
        text = input.textContent;
        return new Promise((resolve) => (finish = resolve));
      },
    });
    while (!text) await new Promise((resolve) => setTimeout(resolve, 5));
    return { id: rows[0]!.id, emailed: () => text, finish, sending };
  }

  /** Polls PostgreSQL's own view of waiting sessions, up to two seconds; false when it never arrived. */
  async function waitUntil(reached: () => Promise<boolean>): Promise<boolean> {
    for (let poll = 0; poll < 400; poll += 1) {
      if (await reached()) return true;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return false;
  }

  /**
   * Stops a transaction right after its UPDATE of a row that `when` matches (SQL over NEW and OLD),
   * holding every lock it took until `release()`. A trigger in this file's schema waits on an
   * advisory lock that the test holds; `remove()` drops both, even after a failure.
   */
  async function holdAfterUpdate(table: string, when: string) {
    const name = `hold_${randomUUID().replaceAll("-", "")}`;
    const key = `hashtext('${name}')`;
    const gate = await pool!.connect();
    await pool!.query(`
      CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NULL; END $$`);
    await pool!.query(`
      CREATE TRIGGER ${name} AFTER UPDATE ON ${table}
      FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${name}()`);
    await gate.query(`SELECT pg_advisory_lock(${key})`);
    return {
      reached: () =>
        waitUntil(async () => {
          const { rows } = await pool!.query(
            "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
          );
          return rows.length > 0;
        }),
      release: async () => void (await gate.query(`SELECT pg_advisory_unlock(${key})`)),
      remove: async () => {
        await gate.query("SELECT pg_advisory_unlock_all()");
        gate.release();
        await pool!.query(`DROP TRIGGER ${name} ON ${table}`);
        await pool!.query(`DROP FUNCTION ${name}()`);
      },
    };
  }

  it("lets a send settle while a start request for its invitation runs: neither waits, the provider id recorded, no second send", async () => {
    await configureCapacity(2);
    const invited = newAddress("settling");
    // A slow settlement: it holds the sent row's lock until released.
    const settlement = await holdAfterUpdate(
      "exomem_email_outbox",
      `NEW.state = 'sent' AND NEW.recipient = '${invited}'`
    );
    try {
      const inFlight = await pauseInvitationSend(invited);
      inFlight.finish({ success: true, messageId: "provider-id-1" });
      assert.ok(await settlement.reached(), "the settlement did not reach its hold");

      // The request writes only its own code and email, so it finishes while the settlement holds.
      const asked = await startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized: invited,
        timeZone: null,
        mode: "open",
      });
      await settlement.release();

      // Both finish. A deadlock aborts one of them with 40P01.
      assert.equal(await inFlight.sending, "sent");
      assert.equal(asked.outcome, "invitation_waiting");
      assert.ok(asked.emailId);
      const row = (
        await pool!.query<{ state: string; provider_message_id: string | null; attempts: number }>(
          "SELECT state, provider_message_id, attempts FROM exomem_email_outbox WHERE id = $1",
          [inFlight.id]
        )
      ).rows[0]!;
      assert.deepEqual(row, { state: "sent", provider_message_id: "provider-id-1", attempts: 1 });

      // Nothing is left to send twice: only the request's own email goes out.
      const sent: string[] = [];
      await drainExomemEmailOutbox(
        {},
        {
          sendEmail: async (input) => {
            sent.push(input.subject);
            return { success: true, messageId: "message-2" };
          },
        }
      );
      assert.equal(sent.length, 1);
      assert.match(sent[0]!, /is your Evermatter code/);
    } finally {
      await settlement.remove();
    }
  });

  it("cancels an invitation-waiting email queued before it carried a link, as a cancellation and not a failure", async () => {
    await configureCapacity(2);
    const invited = newAddress("legacy");
    const digest = await inviteAddress(invited);
    const { rows } = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_invites WHERE token_digest = $1",
      [digest]
    );
    // The payload the earlier version queued: the invitation's id and nothing else.
    const emailId = await enqueueExomemEmail(executeExomemSql, {
      kind: "invitation_waiting",
      dedupeKey: `invitation-waiting:${rows[0]!.id}:legacy`,
      recipient: invited,
      recipientTimeZone: null,
      recipientEmailScheme: null,
      payload: { version: 1, inviteId: rows[0]!.id },
    });
    let providerCalls = 0;

    const delivery = await dispatchExomemEmail(emailId!, {
      sendEmail: async () => {
        providerCalls += 1;
        return { success: true, messageId: "message-1" };
      },
    });

    assert.equal(delivery, "cancelled");
    assert.equal(providerCalls, 0);
    assert.deepEqual(
      (
        await pool!.query("SELECT state, last_error_code FROM exomem_email_outbox WHERE id = $1", [
          emailId,
        ])
      ).rows,
      [{ state: "cancelled", last_error_code: "EMAIL_PRECONDITION_GONE" }]
    );
  });

  it("refuses an invalid Turnstile token with 400 and writes nothing at all", async () => {
    const { POST } = await import("../../../app/api/exomem/access/start/route");
    process.env.EXOMEM_TURNSTILE_SECRET_KEY = TURNSTILE_ALWAYS_FAILS;
    process.env.EXOMEM_SELF_SERVE_ADMISSION = "open";
    await configureCapacity(1);

    const response = await POST(
      startRequest({ email: newAddress("bot"), turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" })
    );

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { success: false, error: "challenge_failed" });
    assert.equal(response.headers.getSetCookie().length, 0);
    assert.equal(siteverifyCalls, 1);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_email_outbox"), 0);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_invites"), 0);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_waitlist_entries"), 0);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_rate_limit_buckets"), 0);
  });

  it("tells a person whose address a browser accepts but the server cannot use, and queues nothing", async () => {
    const { POST } = await import("../../../app/api/exomem/access/start/route");
    process.env.EXOMEM_SELF_SERVE_ADMISSION = "open";
    await configureCapacity(1);

    // A browser's email field accepts a host with no dot; the server does not.
    const response = await POST(
      startRequest({ email: "person@localhost", turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" })
    );

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { success: false, error: "invalid_email" });
    assert.equal(response.headers.getSetCookie().length, 0);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_email_outbox"), 0);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_access_delivery_outbox"), 0);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_waitlist_entries"), 0);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_rate_limit_buckets"), 0);
  });

  it("proceeds under the rate limits when siteverify cannot be reached", async () => {
    const { POST } = await import("../../../app/api/exomem/access/start/route");
    siteverifyReachable = false;
    process.env.EXOMEM_SELF_SERVE_ADMISSION = "open";
    await configureCapacity(1);
    const email = newAddress("outage");

    const response = await POST(startRequest({ email, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" }));

    assert.equal(response.status, 202);
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_email_outbox WHERE recipient = $1", [email]),
      1
    );
    // The request's address, browser and network limits, and the admission's pace.
    assert.equal(await count("SELECT count(*) AS n FROM exomem_rate_limit_buckets"), 4);
  });

  it("admits exactly one of many simultaneous starts at the last free slot and queues the rest", async () => {
    await configureCapacity(1);
    const addresses = Array.from({ length: 8 }, (_, index) => newAddress(`race-${index}`));

    const outcomes = await Promise.all(
      addresses.map((emailNormalized) =>
        startSelfServeAtomic({
          browserChallengeDigest: randomBytes(32),
          emailNormalized,
          timeZone: null,
          mode: "open",
        })
      )
    );

    assert.equal(outcomes.filter(({ outcome }) => outcome === "admitted").length, 1);
    assert.equal(outcomes.filter(({ outcome }) => outcome === "waitlisted").length, 7);
    assert.equal(await count("SELECT count(*) AS n FROM exomem_invites WHERE self_serve"), 1);
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_waitlist_entries WHERE admitted_at IS NULL"),
      7
    );

    // A slot frees while people wait: a newcomer still joins the back.
    await configureCapacity(2);
    const newcomer = newAddress("newcomer");
    assert.equal(
      (
        await startSelfServeAtomic({
          browserChallengeDigest: randomBytes(32),
          emailNormalized: newcomer,
          timeZone: null,
          mode: "open",
        })
      ).outcome,
      "waitlisted"
    );
    assert.equal(await count("SELECT count(*) AS n FROM exomem_invites WHERE self_serve"), 1);
    const last = await pool!.query<{ email_normalized: string }>(
      "SELECT email_normalized FROM exomem_waitlist_entries ORDER BY created_at DESC, id DESC LIMIT 1"
    );
    assert.equal(last.rows[0]!.email_normalized, newcomer);
  });

  it("promotes the oldest waiting person once when a slot frees, with exactly one email, and only while open", async () => {
    await configureCapacity(1);
    const holder = newAddress("holder");
    const nowAnOwner = newAddress("now-an-owner");
    const first = newAddress("first-waiting");
    const second = newAddress("second-waiting");
    for (const emailNormalized of [holder, nowAnOwner, first, second]) {
      await startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized,
        timeZone: null,
        mode: "open",
      });
    }
    // The oldest waiting address came to own an Exomem another way.
    const owner = await pool!.query<{ id: string }>(
      "INSERT INTO exomem_users (email, email_verified_at) VALUES ($1, now()) RETURNING id",
      [nowAnOwner]
    );
    await pool!.query(
      "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running')",
      [owner.rows[0]!.id]
    );
    await configureCapacity(2);

    assert.deepEqual(await promoteWaitlistedPeople({ mode: "waitlist" }), {
      status: "not_open",
      promoted: null,
      settled: null,
    });
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM exomem_waitlist_entries WHERE admitted_at IS NOT NULL"
      ),
      0
    );

    const runs = await Promise.all([
      promoteWaitlistedPeople({ mode: "open" }),
      promoteWaitlistedPeople({ mode: "open" }),
    ]);

    assert.equal(
      runs.reduce((total, run) => total + (run.promoted ?? 0), 0),
      1
    );
    assert.equal(
      runs.reduce((total, run) => total + (run.settled ?? 0), 0),
      1
    );
    const entries = await pool!.query<{ email_normalized: string; admitted: boolean }>(
      "SELECT email_normalized, admitted_at IS NOT NULL AS admitted FROM exomem_waitlist_entries ORDER BY created_at, id"
    );
    assert.deepEqual(
      entries.rows.map((row) => [row.email_normalized, row.admitted]),
      [
        [first, true],
        [second, false],
      ]
    );
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_email_outbox WHERE kind = 'place_opened'"),
      1
    );
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM exomem_email_outbox WHERE kind = 'place_opened' AND recipient = $1",
        [first]
      ),
      1
    );
  });

  it("queues a newcomer and promotes nobody once the hour's self-serve admissions are used, while places are free", async () => {
    await configureCapacity(5);
    process.env.EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR = "1";
    const paced = newAddress("paced");
    const logs: string[] = [];
    setOperationalEventSinkForTests((line) => logs.push(line));
    try {
      assert.equal(
        (
          await startSelfServeAtomic({
            browserChallengeDigest: randomBytes(32),
            emailNormalized: newAddress("first"),
            timeZone: null,
            mode: "open",
          })
        ).outcome,
        "admitted"
      );
      assert.equal(
        (
          await startSelfServeAtomic({
            browserChallengeDigest: randomBytes(32),
            emailNormalized: paced,
            timeZone: null,
            mode: "open",
          })
        ).outcome,
        "waitlisted"
      );
      assert.deepEqual(await promoteWaitlistedPeople({ mode: "open" }), {
        status: "ran",
        promoted: 0,
        settled: 0,
      });
    } finally {
      setOperationalEventSinkForTests(null);
    }

    // Queued exactly as a full Cloud queues: a waitlist place and its one email.
    assert.equal(await count("SELECT count(*) AS n FROM exomem_invites WHERE self_serve"), 1);
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM exomem_waitlist_entries WHERE email_normalized = $1 AND admitted_at IS NULL",
        [paced]
      ),
      1
    );
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM exomem_email_outbox WHERE kind = 'waitlist' AND recipient = $1",
        [paced]
      ),
      1
    );
    // Each refusal raises the alert, and the alert names nobody.
    const alerts = logs.filter((line) => JSON.parse(line).event === "access.start.admission_paced");
    assert.equal(alerts.length, 2);
    assert.equal(alerts.join(" ").includes(paced), false);

    // The next hour, the queue moves again.
    await pool!.query(
      "UPDATE exomem_rate_limit_buckets SET window_started_at = now() - interval '2 hours'"
    );
    assert.deepEqual(await promoteWaitlistedPeople({ mode: "open" }), {
      status: "ran",
      promoted: 1,
      settled: 0,
    });
  });

  it("refuses an unknown invitation without waiting on the capacity lock", async () => {
    await configureCapacity(1);
    const holder = await pool!.connect();
    try {
      await holder.query("BEGIN");
      await lockCloudCapacity(taggedSql(holder));
      const answer = await Promise.race([
        redeemCloudInviteAtomic({
          tokenDigest: randomBytes(32),
          sessionDigest: randomBytes(32),
          csrfDigest: randomBytes(32),
          sessionExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        }),
        new Promise((resolve) => setTimeout(resolve, 2_000, "waited on the lock")),
      ]);
      assert.equal(answer, null);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });

  it("keeps a waiting person's place when they ask again, and sends the back of the queue to one whose link lapsed", async () => {
    await configureCapacity(0);
    const early = newAddress("early");
    const later = newAddress("later");
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: early,
      timeZone: "Europe/Paris",
      mode: "open",
    });
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: later,
      timeZone: null,
      mode: "open",
    });
    const before = await pool!.query<{ id: string }>(
      "SELECT id FROM exomem_waitlist_entries WHERE email_normalized = $1",
      [early]
    );

    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: early,
      timeZone: "Asia/Kolkata",
      mode: "open",
    });

    const after = await pool!.query<{ id: string; time_zone: string }>(
      "SELECT id, time_zone FROM exomem_waitlist_entries WHERE email_normalized = $1",
      [early]
    );
    assert.equal(after.rows[0]!.id, before.rows[0]!.id);
    // A start request carries the zone only for delivery, never for a stored preference.
    assert.equal(after.rows[0]!.time_zone, null);
    // One waitlist email per entry, however often they ask.
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM exomem_email_outbox WHERE kind = 'waitlist' AND recipient = $1",
        [early]
      ),
      1
    );

    // The early person is promoted, lets the start link lapse, and asks again.
    await configureCapacity(1);
    assert.deepEqual(await promoteWaitlistedPeople({ mode: "open" }), {
      status: "ran",
      promoted: 1,
      settled: 0,
    });
    await pool!.query(
      "UPDATE exomem_invites SET created_at = now() - interval '3 days', expires_at = now() - interval '1 hour' WHERE email_normalized = $1",
      [early]
    );
    await configureCapacity(0);
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: early,
      timeZone: null,
      mode: "open",
    });

    const queue = await pool!.query<{ email_normalized: string }>(
      "SELECT email_normalized FROM exomem_waitlist_entries WHERE admitted_at IS NULL ORDER BY created_at, id"
    );
    assert.deepEqual(
      queue.rows.map((row) => row.email_normalized),
      [later, early]
    );
  });

  it("adds a same-expiry link on a repeat request, keeps the earlier one, counts the address once, and revokes the rest on use", async () => {
    await configureCapacity(2);
    const repeater = newAddress("repeater");
    assert.equal(
      (
        await startSelfServeAtomic({
          browserChallengeDigest: randomBytes(32),
          emailNormalized: repeater,
          timeZone: null,
          mode: "open",
        })
      ).outcome,
      "admitted"
    );
    assert.equal(
      (
        await startSelfServeAtomic({
          browserChallengeDigest: randomBytes(32),
          emailNormalized: repeater,
          timeZone: null,
          mode: "open",
        })
      ).outcome,
      "reissued"
    );
    const links = await pool!.query<{ token_digest: Buffer; expires_at: string }>(
      "SELECT token_digest, expires_at::text FROM exomem_invites WHERE email_normalized = $1 AND revoked_at IS NULL ORDER BY created_at",
      [repeater]
    );
    assert.equal(links.rows.length, 2);
    assert.equal(links.rows[0]!.expires_at, links.rows[1]!.expires_at);

    // Two links, one address, one place: the second place is still free.
    assert.equal(
      (
        await startSelfServeAtomic({
          browserChallengeDigest: randomBytes(32),
          emailNormalized: newAddress("next"),
          timeZone: null,
          mode: "open",
        })
      ).outcome,
      "admitted"
    );
    assert.equal(
      (
        await startSelfServeAtomic({
          browserChallengeDigest: randomBytes(32),
          emailNormalized: newAddress("last"),
          timeZone: null,
          mode: "open",
        })
      ).outcome,
      "waitlisted"
    );

    const redeemed = await redeemCloudInviteAtomic({
      tokenDigest: links.rows[0]!.token_digest,
      sessionDigest: randomBytes(32),
      csrfDigest: randomBytes(32),
      sessionExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    assert.ok(redeemed);
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM exomem_invites WHERE email_normalized = $1 AND consumed_at IS NULL AND revoked_at IS NULL",
        [repeater]
      ),
      0
    );
  });

  // Asking again hands out a younger link. If Cloud then shrinks, the person
  // must still redeem in the turn their first link gave them.
  it("redeems a person who asked again in their first link's turn when capacity shrinks", async () => {
    await configureCapacity(2);
    const early = newAddress("early");
    const later = newAddress("later");
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: early,
      timeZone: null,
      mode: "open",
    });
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: later,
      timeZone: null,
      mode: "open",
    });
    assert.equal(
      (
        await startSelfServeAtomic({
          browserChallengeDigest: randomBytes(32),
          emailNormalized: early,
          timeZone: null,
          mode: "open",
        })
      ).outcome,
      "reissued"
    );
    await configureCapacity(1);
    const earlyNewest = await pool!.query<{ token_digest: Buffer }>(
      "SELECT token_digest FROM exomem_invites WHERE email_normalized = $1 ORDER BY created_at DESC LIMIT 1",
      [early]
    );
    const laterLink = await pool!.query<{ token_digest: Buffer }>(
      "SELECT token_digest FROM exomem_invites WHERE email_normalized = $1",
      [later]
    );
    const redemption = (tokenDigest: Buffer) => ({
      tokenDigest,
      sessionDigest: randomBytes(32),
      csrfDigest: randomBytes(32),
      sessionExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    assert.ok(await redeemCloudInviteAtomic(redemption(earlyNewest.rows[0]!.token_digest)));
    await assert.rejects(
      redeemCloudInviteAtomic(redemption(laterLink.rows[0]!.token_digest)),
      (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "HOSTED_ADMISSION_CLOSED"
    );
  });

  it("keeps retrying a start email through a provider outage while its code lives, then gives the place back", async () => {
    await configureCapacity(1);
    const email = newAddress("outage");
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: email,
      timeZone: null,
      mode: "open",
    });
    const providerDown = async () => ({ success: false });

    const duringOutage = await drainExomemEmailOutbox({}, { sendEmail: providerDown });

    assert.equal(duringOutage.retryScheduled, 1);
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM exomem_invites WHERE email_normalized = $1 AND revoked_at IS NULL",
        [email]
      ),
      1
    );

    // The code comes within a minute of its deadline before the next retry. Only the code row
    // moves: the email fails without a send, and the start link, which nobody can use without
    // its code, is revoked with the same cause, so its place returns.
    await pool!.query(
      `UPDATE exomem_invite_codes SET expires_at = now() + interval '30 seconds'
       WHERE invite_id IN (SELECT id FROM exomem_invites WHERE email_normalized = $1)`,
      [email]
    );
    await pool!.query("UPDATE exomem_email_outbox SET not_before = now() WHERE recipient = $1", [
      email,
    ]);
    let sends = 0;
    const atDeadline = await drainExomemEmailOutbox(
      {},
      {
        sendEmail: async () => {
          sends += 1;
          return { success: true, messageId: "never" };
        },
      }
    );
    assert.equal(atDeadline.failed, 1);
    assert.equal(sends, 0, "a dead code is never sent");
    const settled = await pool!.query<{ email_code: string; link_code: string }>(
      `SELECT outbox.last_error_code AS email_code, link.delivery_error_code AS link_code
       FROM exomem_email_outbox AS outbox
       JOIN exomem_invites AS link ON link.email_normalized = outbox.recipient
       WHERE outbox.recipient = $1 AND link.revoked_at IS NOT NULL`,
      [email]
    );
    assert.deepEqual(settled.rows, [
      { email_code: "EMAIL_CODE_DEAD", link_code: "EMAIL_CODE_DEAD" },
    ]);
    assert.equal(
      (await getCloudCapacityStatus(executeExomemSql)).outstandingInvitations,
      0,
      "the place returned"
    );
  });

  // A refused waitlist email costs nobody their place, so it fails at once. A
  // refused start link retries: failing it would revoke the link and its place.
  for (const [kind, status, settles] of [
    ["waitlist", 400, true],
    ["waitlist", 503, false],
    ["start", 400, false],
  ] as const) {
    it(`${settles ? "fails at once" : "retries"} a ${kind} email the provider answers ${status}`, async () => {
      await configureCapacity(kind === "start" ? 1 : 0);
      const email = newAddress(`${kind}-${status}`);
      await startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized: email,
        timeZone: null,
        mode: "open",
      });

      const drained = await drainExomemEmailOutbox(
        {},
        { sendEmail: async () => ({ success: false, status }) }
      );

      assert.equal(drained.failed, settles ? 1 : 0);
      assert.equal(drained.retryScheduled, settles ? 0 : 1);
      const row = await pool!.query<{ kind: string; state: string; last_error_code: string }>(
        "SELECT kind, state, last_error_code FROM exomem_email_outbox WHERE recipient = $1",
        [email]
      );
      assert.deepEqual(row.rows[0], {
        kind,
        state: settles ? "failed" : "pending",
        last_error_code: status === 400 ? "EMAIL_REFUSED" : "EMAIL_DELIVERY_UNAVAILABLE",
      });
      // The person keeps what they had: a place in the queue, or a live start link.
      assert.equal(
        await count(
          kind === "start"
            ? "SELECT count(*) AS n FROM exomem_invites WHERE email_normalized = $1 AND revoked_at IS NULL"
            : "SELECT count(*) AS n FROM exomem_waitlist_entries WHERE email_normalized = $1 AND admitted_at IS NULL",
          [email]
        ),
        1
      );
    });
  }

  it("sends a start link ahead of an older waitlist email", async () => {
    await configureCapacity(1);
    const admitted = newAddress("admitted");
    const waiting = newAddress("waiting");
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: admitted,
      timeZone: null,
      mode: "open",
    });
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: waiting,
      timeZone: null,
      mode: "open",
    });
    await pool!.query(
      "UPDATE exomem_email_outbox SET created_at = now() - interval '1 hour', not_before = now() - interval '1 hour' WHERE recipient = $1",
      [waiting]
    );
    const sentTo: string[] = [];

    await drainExomemEmailOutbox(
      { maxMessages: 1 },
      {
        sendEmail: async (input) => {
          sentTo.push(input.to);
          return { success: true };
        },
      }
    );

    assert.deepEqual(sentTo, [admitted]);
  });

  it("clears settled email addresses after 30 days and deletes waitlist entries 180 days after their last activity", async () => {
    await configureCapacity(0);
    const stale = newAddress("stale");
    const recent = newAddress("recent");
    const recentLink = newAddress("recent-link");
    const owner = newAddress("owner");
    for (const emailNormalized of [stale, recent, recentLink, owner]) {
      await startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized,
        timeZone: null,
        mode: "open",
      });
    }
    await drainExomemEmailOutbox({}, { sendEmail: async () => ({ success: true }) });
    await pool!.query(
      "UPDATE exomem_email_outbox SET updated_at = now() - interval '31 days' WHERE recipient = $1",
      [stale]
    );
    await pool!.query(
      "UPDATE exomem_waitlist_entries SET updated_at = now() - interval '181 days' WHERE email_normalized = ANY($1)",
      [[stale, recentLink, owner]]
    );
    // Their last request is old, but their start link lapsed only 10 days ago.
    await pool!.query(
      `INSERT INTO exomem_invites (
         token_digest, email_normalized, entitlement_source, entitlement_capabilities,
         entitlement_limits, created_by_principal_digest, created_at, expires_at, self_serve
       ) VALUES ($1, $2, 'paddle', '[]'::jsonb, '{}'::jsonb, $3,
                 now() - interval '12 days', now() - interval '10 days', true)`,
      [randomBytes(32), recentLink, randomBytes(32)]
    );
    // An address that owns an Exomem keeps its entry; account deletion removes it.
    const ownerUser = await pool!.query<{ id: string }>(
      "INSERT INTO exomem_users (email, email_verified_at) VALUES ($1, now()) RETURNING id",
      [owner]
    );
    await pool!.query(
      "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running')",
      [ownerUser.rows[0]!.id]
    );

    assert.equal(await clearSettledEmailRecipients(), 1);
    assert.deepEqual(await pruneStaleSelfServeRecords(), { waitlistEntries: 1, startLinks: 0 });

    const cleared = await pool!.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE recipient IS NULL"
    );
    assert.equal(cleared.rows[0]!.n, 1);
    assert.equal(
      await count("SELECT count(*) AS n FROM exomem_email_outbox WHERE recipient = $1", [stale]),
      0
    );
    const kept = await pool!.query<{ email_normalized: string }>(
      "SELECT email_normalized FROM exomem_waitlist_entries"
    );
    assert.deepEqual(
      kept.rows.map((row) => row.email_normalized).sort(),
      [owner, recent, recentLink].sort()
    );
  });

  it("deletes a non-customer's unused start links 180 days after their last activity, and keeps the rest", async () => {
    async function linkExpired200DaysAgo(
      email: string,
      kind: { selfServe: boolean; revoked: boolean }
    ): Promise<string> {
      const { rows } = await pool!.query<{ id: string }>(
        `INSERT INTO exomem_invites (
           token_digest, email_normalized, entitlement_source, entitlement_capabilities,
           entitlement_limits, created_by_principal_digest, created_at, expires_at,
           revoked_at, self_serve
         ) VALUES ($1, $2, 'paddle', '[]'::jsonb, '{}'::jsonb, $3,
                   now() - interval '202 days', now() - interval '200 days',
                   CASE WHEN $4 THEN now() - interval '201 days' END, $5)
         RETURNING id`,
        [randomBytes(32), email, randomBytes(32), kind.revoked, kind.selfServe]
      );
      return rows[0]!.id;
    }
    // Promoted, asked again, then let both links lapse: the admitted entry
    // names one of the links it is deleted with.
    const lapsed = newAddress("lapsed");
    await linkExpired200DaysAgo(lapsed, { selfServe: true, revoked: true });
    const promotedLink = await linkExpired200DaysAgo(lapsed, { selfServe: true, revoked: false });
    await pool!.query(
      `INSERT INTO exomem_waitlist_entries (email_normalized, created_at, updated_at, admitted_at, admitted_invite_id)
       VALUES ($1, now() - interval '210 days', now() - interval '203 days', now() - interval '203 days', $2)`,
      [lapsed, promotedLink]
    );
    // An old link, but the person asked again 10 days ago.
    const askedAgain = newAddress("asked-again");
    await linkExpired200DaysAgo(askedAgain, { selfServe: true, revoked: false });
    await pool!.query(
      `INSERT INTO exomem_waitlist_entries (email_normalized, created_at, updated_at)
       VALUES ($1, now() - interval '10 days', now() - interval '10 days')`,
      [askedAgain]
    );
    // A customer's spare link, and an operator invitation nobody used.
    const customer = newAddress("customer");
    await linkExpired200DaysAgo(customer, { selfServe: true, revoked: true });
    const customerUser = await pool!.query<{ id: string }>(
      "INSERT INTO exomem_users (email, email_verified_at) VALUES ($1, now()) RETURNING id",
      [customer]
    );
    await pool!.query(
      "INSERT INTO exomem_tenants (owner_user_id, status, desired_state) VALUES ($1, 'active', 'running')",
      [customerUser.rows[0]!.id]
    );
    const invited = newAddress("invited");
    await linkExpired200DaysAgo(invited, { selfServe: false, revoked: false });

    assert.deepEqual(await pruneStaleSelfServeRecords(), { waitlistEntries: 1, startLinks: 2 });

    const links = await pool!.query<{ email_normalized: string }>(
      "SELECT email_normalized FROM exomem_invites"
    );
    assert.deepEqual(
      links.rows.map((row) => row.email_normalized).sort(),
      [askedAgain, customer, invited].sort()
    );
    const entries = await pool!.query<{ email_normalized: string }>(
      "SELECT email_normalized FROM exomem_waitlist_entries"
    );
    assert.deepEqual(
      entries.rows.map((row) => row.email_normalized),
      [askedAgain]
    );
  });

  it("shows the operator the free places admission uses, and unknown when capacity is stale", async () => {
    await configureCapacity(3);
    const repeater = newAddress("repeater");
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: repeater,
      timeZone: null,
      mode: "open",
    });
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: repeater,
      timeZone: null,
      mode: "open",
    });

    const observed = await getCloudCapacityStatus(executeExomemSql);
    assert.equal(observed.freePlaces, 2);
    assert.equal(observed.outstandingInvitations, 1);

    await pool!.query(
      "UPDATE exomem_cloud_capacity SET observed_at = now() - interval '10 minutes'"
    );
    const stale = await getCloudCapacityStatus(executeExomemSql);
    assert.equal(stale.freePlaces, null);
    assert.equal(stale.freePlacesUnknownReason, "capacity_not_observed");
  });

  it("sends a start code once, with its deadline in the requester's time, and cancels one whose link was revoked before it went out", async () => {
    await configureCapacity(2);
    const kept = newAddress("kept");
    const revoked = newAddress("revoked");
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: kept,
      timeZone: "Europe/Paris",
      mode: "open",
    });
    await startSelfServeAtomic({
      browserChallengeDigest: randomBytes(32),
      emailNormalized: revoked,
      timeZone: null,
      mode: "open",
    });
    await pool!.query("UPDATE exomem_invites SET revoked_at = now() WHERE email_normalized = $1", [
      revoked,
    ]);
    const sent: Array<{ to: string; textContent: string }> = [];
    const sendEmail = async (input: { to: string; textContent: string }) => {
      sent.push({ to: input.to, textContent: input.textContent });
      return { success: true, messageId: "message-1" };
    };

    const firstDrain = await drainExomemEmailOutbox({}, { sendEmail });
    const secondDrain = await drainExomemEmailOutbox({}, { sendEmail });

    assert.equal(firstDrain.sent, 1);
    assert.equal(firstDrain.cancelled, 1);
    assert.equal(secondDrain.claimed, 0);
    assert.deepEqual(
      sent.map((email) => email.to),
      [kept]
    );
    assert.match(sent[0]!.textContent, /Your code: \d{6}/);
    assert.doesNotMatch(sent[0]!.textContent, /\/exomem\/invite#/);
    // The code's deadline is the requester's Paris time, not UTC.
    const code = await pool!.query<{ expires_at: Date }>(
      `SELECT code.expires_at FROM exomem_invite_codes AS code
       JOIN exomem_invites AS invite ON invite.id = code.invite_id
       WHERE invite.email_normalized = $1`,
      [kept]
    );
    const parisTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Paris",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(code.rows[0]!.expires_at);
    assert.match(sent[0]!.textContent, new RegExp(`until ${parisTime} \\(`));
    const settled = await pool!.query<{ recipient: string; state: string; has_payload: boolean }>(
      "SELECT recipient::text, state, payload_ciphertext IS NOT NULL AS has_payload FROM exomem_email_outbox ORDER BY recipient"
    );
    assert.deepEqual(
      Object.fromEntries(settled.rows.map((row) => [row.recipient, [row.state, row.has_payload]])),
      { [kept]: ["sent", false], [revoked]: ["cancelled", false] }
    );
  });

  // The count gives an address that already holds a cell no place; the issue
  // gate must agree, or a full Cloud refuses an existing customer's invite.
  it("issues an operator invite to an address that already holds a Cloud cell, even when Cloud is full", async () => {
    await configureCapacity(1);
    const customer = newAddress("customer");
    const operatorInvite = (tokenDigest: Buffer) =>
      createInviteRecord({
        tokenDigest,
        emailNormalized: customer,
        entitlementSource: "complimentary",
        capabilities: EXOMEM_INVITE_CAPABILITIES,
        resourceLimits: EXOMEM_INVITE_LIMITS,
        operatorPrincipalDigest: randomBytes(32),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });
    const first = randomBytes(32);
    await operatorInvite(first);
    assert.ok(
      await redeemCloudInviteAtomic({
        tokenDigest: first,
        sessionDigest: randomBytes(32),
        csrfDigest: randomBytes(32),
        sessionExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })
    );

    await operatorInvite(randomBytes(32));

    const status = await getCloudCapacityStatus(executeExomemSql);
    assert.equal(status.freePlaces, 0);
    assert.equal(status.outstandingInvitations, 0);
  });

  for (const entitlementSource of ["paddle", "complimentary"] as const) {
    it(`refuses a ${entitlementSource} operator invite when every Cloud place is already promised`, async () => {
      await configureCapacity(1);
      await startSelfServeAtomic({
        browserChallengeDigest: randomBytes(32),
        emailNormalized: newAddress("holder"),
        timeZone: null,
        mode: "open",
      });

      await assert.rejects(
        createInviteRecord({
          tokenDigest: randomBytes(32),
          emailNormalized: newAddress("invited"),
          entitlementSource,
          capabilities: [],
          resourceLimits: {},
          operatorPrincipalDigest: randomBytes(32),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        }),
        (error: unknown) =>
          error instanceof Error && "code" in error && error.code === "CAPACITY_UNAVAILABLE"
      );
      assert.equal(await count("SELECT count(*) AS n FROM exomem_invites WHERE NOT self_serve"), 0);
    });
  }
});
