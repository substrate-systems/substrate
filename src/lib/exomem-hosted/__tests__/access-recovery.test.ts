import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { NextRequest } from "next/server";
import { applyMigrations } from "../../../../scripts/migrate";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  createMagicAccessToken,
  type ExomemSql,
} from "../db";
import type { SendTransactionalEmailInput, SendTransactionalEmailResult } from "@/lib/brevo";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { setOperationalEventSinkForTests } from "../observability";
import { EXOMEM_RATE_LIMITS, hashRateLimitKey } from "../rate-limit";
import { encryptSecret, tokenDigest } from "../security";
import { resolveExomemSession } from "../sessions";
import { ACCESS_RECOVERY_COOKIE } from "../renamed-cookies";

const EXOMEM_ACCESS_RECOVERY_COOKIE = ACCESS_RECOVERY_COOKIE.name;

process.env.EXOMEM_CONTROL_PLANE_KEY ??= randomBytes(32).toString("base64url");
const originalKey = process.env.EXOMEM_CONTROL_PLANE_KEY;
const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const callbacks: Array<() => Promise<void>> = [];
let registrationFails = false;
let provider: (
  input: SendTransactionalEmailInput
) => Promise<SendTransactionalEmailResult> = async () => ({ success: true });
let start: typeof import("@/app/api/exomem/access/start/route").POST;
let magicLink: typeof start;
let recovery: typeof import("../access-recovery");
let drainMagicLinkDeliveries: typeof import("../access-delivery").drainMagicLinkDeliveries;
before(async () => {
  const nextServer = await import("next/server");
  mock.module("next/server", {
    namedExports: {
      NextRequest: nextServer.NextRequest,
      NextResponse: nextServer.NextResponse,
      after: (callback: () => Promise<void>) => {
        if (registrationFails) throw new Error("request scope unavailable");
        callbacks.push(callback);
      },
    },
  });
  mock.module("@/lib/brevo", {
    namedExports: {
      sendTransactionalEmail: (input: SendTransactionalEmailInput) => provider(input),
    },
  });
  mock.module("../turnstile", {
    namedExports: { verifyTurnstileToken: async () => "passed" },
  });
  ({ POST: start } = await import("@/app/api/exomem/access/start/route"));
  ({ POST: magicLink } = await import("@/app/api/exomem/access/magic-link/route"));
  recovery = await import("../access-recovery");
  ({ drainMagicLinkDeliveries } = await import("../access-delivery"));
  mock.method(globalThis, "fetch", async () => {
    throw new Error("external effects blocked");
  });
});
after(() => mock.reset());

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    const query = strings.reduce(
      (text, part, index) => text + part + (index < values.length ? `$${index + 1}` : ""),
      ""
    );
    const result = await client.query(query, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  };
}

function request(path: string, body: object, cookie?: string): NextRequest {
  return new Request(`https://app.example.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      host: "app.example.test",
      "x-forwarded-for": "203.0.113.45",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

it("the opaque receipt has a distinct purpose, bounded expiry, and no authentication authority", async () => {
  const material = recovery.mintAccessRecoveryReceipt({
    email: "owner@example.test",
    timeZone: "Europe/London",
    emailScheme: null,
    challengeDigest: randomBytes(32),
    prior: null,
  });
  const cookie = `${EXOMEM_ACCESS_RECOVERY_COOKIE}=${material.token}`;
  const input = request("/api/exomem/access/start", {}, cookie);
  assert.equal(material.ttl, 3600);
  assert.ok(material.token.length < 2048);
  assert.equal(material.token.includes("owner@example.test"), false);
  assert.equal(recovery.readAccessRecoveryReceipt(input)?.email, "owner@example.test");
  assert.equal(
    recovery.readAccessRecoveryReceipt(input, new Date(material.receipt.expiresAt)),
    null
  );
  await assert.rejects(resolveExomemSession(input), { code: "EXOMEM_SESSION_INVALID" });
  const wrongPurpose = Buffer.from(
    JSON.stringify(encryptSecret(JSON.stringify({ ...material.receipt, purpose: "session" })))
  ).toString("base64url");
  assert.equal(
    recovery.readAccessRecoveryReceipt(
      request("/api/exomem/access/start", {}, `${EXOMEM_ACCESS_RECOVERY_COOKIE}=${wrongPurpose}`)
    ),
    null
  );
});

describe("start answers through real access routes and PostgreSQL", { skip: !databaseUrl }, () => {
  let pool: Pool;
  let schema: string;
  let sql: ExomemSql;
  before(async () => {
    schema = `access_recovery_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString(), max: 3 });
    sql = taggedSql(pool);
    __setExomemSqlForTests(sql);
    __setExomemTransactionForTests(async (work) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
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
  beforeEach(async () => {
    await pool.query("TRUNCATE exomem_users, users CASCADE");
    await pool.query("TRUNCATE exomem_rate_limit_buckets");
    callbacks.length = 0;
    registrationFails = false;
    provider = async () => ({ success: true });
    __setExomemSqlForTests(sql);
  });
  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await pool.end();
    process.env.EXOMEM_CONTROL_PLANE_KEY = originalKey;
  });

  for (const path of ["/api/exomem/access/start", "/api/exomem/access/magic-link"]) {
    it(`${path} returns the uniform response before sending its queued row`, async () => {
      const route = path.endsWith("/start") ? start : magicLink;
      const email = `${randomUUID()}@example.test`;
      const userId = randomUUID();
      await pool.query("INSERT INTO exomem_users (id,email) VALUES ($1,$2)", [userId, email]);
      await pool.query(
        "INSERT INTO exomem_tenants (owner_user_id,status,desired_state) VALUES ($1,'active','running')",
        [userId]
      );
      const backlogOwner = randomUUID();
      const backlogEmail = `${randomUUID()}@example.test`;
      await pool.query("INSERT INTO exomem_users (id,email) VALUES ($1,$2)", [
        backlogOwner,
        backlogEmail,
      ]);
      await pool.query(
        "INSERT INTO exomem_tenants (owner_user_id,status,desired_state) VALUES ($1,'active','running')",
        [backlogOwner]
      );
      const older = await createMagicAccessToken({
        emailNormalized: backlogEmail,
        tokenDigest: randomBytes(32),
        browserChallengeDigest: randomBytes(32),
        expiresAt: new Date(Date.now() + 900_000),
        deliverySecretCiphertext: encryptSecret("unrelated backlog"),
      });
      // A receipt from an earlier request: the route still sends to the address it is given.
      const receipt = recovery.mintAccessRecoveryReceipt({
        email,
        timeZone: null,
        emailScheme: null,
        challengeDigest: randomBytes(32),
        prior: null,
      });
      let sends = 0;
      provider = async (input) => {
        sends += 1;
        assert.equal(input.to, email);
        return { success: true };
      };
      const started = performance.now();
      const response = await route(
        request(path, { email }, `${EXOMEM_ACCESS_RECOVERY_COOKIE}=${receipt.token}`)
      );
      assert.equal(response.status, 202);
      assert.ok(performance.now() - started >= 600);
      assert.equal(sends, 0);
      const body = await response.json();
      assert.deepEqual(Object.keys(body).sort(), [
        "limitedBy",
        "requestId",
        "retryAfterSeconds",
        "retryLimited",
        "status",
        "success",
      ]);
      assert.equal(body.status, "if_eligible_email_sent");
      assert.equal(response.cookies.get("evermatter_session"), undefined);
      assert.equal(callbacks.length, 1);
      await callbacks[0]();
      assert.equal(sends, 1);
      const stored = await pool.query(
        "SELECT outbox.state, outbox.secret_ciphertext, token.delivery_state FROM exomem_access_delivery_outbox outbox JOIN exomem_access_tokens token ON token.id=outbox.token_id WHERE token.user_id=$1",
        [userId]
      );
      assert.deepEqual(stored.rows, [
        { state: "sent", secret_ciphertext: null, delivery_state: "sent" },
      ]);
      assert.ok(older);
      const untouched = await pool.query(
        "SELECT state, attempts FROM exomem_access_delivery_outbox WHERE id=$1",
        [older.deliveryId]
      );
      assert.deepEqual(untouched.rows, [{ state: "pending", attempts: 0 }]);
    });
  }

  for (const failure of ["provider", "registration", "callback"] as const) {
    it(`keeps a ${failure} failure recoverable by the scheduled sender after answering 202`, async () => {
      const userId = randomUUID();
      const email = "retry-owner@example.test";
      await pool.query("INSERT INTO exomem_users (id,email) VALUES ($1,$2)", [userId, email]);
      await pool.query(
        "INSERT INTO exomem_tenants (owner_user_id,status,desired_state) VALUES ($1,'active','running')",
        [userId]
      );
      registrationFails = failure === "registration";
      provider = async () => ({ success: false, error: "private-provider-detail" });
      const logs: string[] = [];
      setOperationalEventSinkForTests((line) => logs.push(line));
      try {
        const response = await start(request("/api/exomem/access/start", { email }));
        assert.equal(response.status, 202);
        if (failure === "callback") {
          __setExomemSqlForTests(async () => {
            throw new Error("private-database-detail");
          });
        }
        for (const callback of callbacks) await callback();
      } finally {
        __setExomemSqlForTests(sql);
        setOperationalEventSinkForTests(null);
      }
      assert.equal(logs.join(" ").includes("private-"), false);
      assert.equal(logs.join(" ").includes(email), false);
      assert.ok(
        logs.some((line) => JSON.parse(line).event === "access.magic_link.delivery_failed")
      );
      const pending = await pool.query(
        "SELECT state, attempts, secret_ciphertext IS NOT NULL AS encrypted FROM exomem_access_delivery_outbox"
      );
      assert.deepEqual(pending.rows, [
        { state: "pending", attempts: failure === "provider" ? 1 : 0, encrypted: true },
      ]);
      await pool.query("UPDATE exomem_access_delivery_outbox SET next_attempt_at=now()");
      provider = async (input) => {
        assert.equal(input.to, email);
        return { success: true };
      };
      const recovered = await drainMagicLinkDeliveries();
      assert.equal(recovered.sent, 1);
      const settled = await pool.query(
        "SELECT state, secret_ciphertext FROM exomem_access_delivery_outbox"
      );
      assert.deepEqual(settled.rows, [{ state: "sent", secret_ciphertext: null }]);
    });
  }

  /**
   * A browser's cookies across responses: it stores each Set-Cookie with its path and sends a
   * cookie only to a request path that the cookie's path matches (RFC 6265 section 5.1.4).
   */
  function browserJar() {
    const cookies = new Map<string, { value: string; path: string }>();
    return {
      store(response: Response) {
        for (const line of response.headers.getSetCookie()) {
          const [pair, ...attributes] = line.split(";").map((part) => part.trim());
          const [name, ...value] = pair!.split("=");
          const path = attributes.find((part) => part.toLowerCase().startsWith("path="));
          cookies.set(name!, { value: value.join("="), path: path ? path.slice(5) : "/" });
        }
      },
      header(requestPath: string): string {
        return [...cookies]
          .filter(
            ([, cookie]) =>
              requestPath === cookie.path ||
              (requestPath.startsWith(cookie.path) &&
                (cookie.path.endsWith("/") || requestPath[cookie.path.length] === "/"))
          )
          .map(([name, cookie]) => `${name}=${cookie.value}`)
          .join("; ");
      },
      value: (name: string) => cookies.get(name)?.value,
    };
  }

  // Catches a limited answer that sets a new challenge cookie: the start route never receives the
  // challenge cookie, whose path is the code route's, so the code in the latest email died.
  it("tells an address the limit refused when to retry, in the shared answer shape, and keeps its emailed code usable", async () => {
    const email = "suppressed@example.test";
    const rule = EXOMEM_RATE_LIMITS.startEmail;
    const jar = browserJar();
    const first = await start(
      request("/api/exomem/access/start", { email }, jar.header("/api/exomem/access/start"))
    );
    jar.store(first);
    const emailedChallenge = jar.value("evermatter_magic_challenge");
    assert.ok(emailedChallenge, "the request that sent an email sets its challenge");
    // A minute later, the address's budget is spent.
    await pool.query("DELETE FROM exomem_rate_limit_buckets WHERE scope = $1", [
      EXOMEM_RATE_LIMITS.startBrowser.scope,
    ]);
    await pool.query(
      `INSERT INTO exomem_rate_limit_buckets (scope,key_digest,window_started_at,admitted_count,updated_at)
       VALUES ($1,$2,now(),$3,now())
       ON CONFLICT (scope, key_digest) DO UPDATE SET admitted_count = EXCLUDED.admitted_count`,
      [rule.scope, hashRateLimitKey(rule, email), rule.limit]
    );
    const started = performance.now();
    const limited = await start(
      request("/api/exomem/access/start", { email }, jar.header("/api/exomem/access/start"))
    );
    jar.store(limited);
    assert.ok(performance.now() - started >= 600);
    assert.equal(limited.status, 202);
    const limitedBody = await limited.json();
    const anonymous = await start(
      request("/api/exomem/access/start", { email: "someone-else@example.test" })
    );
    const anonymousBody = await anonymous.json();
    assert.equal(anonymous.status, 202);
    assert.deepEqual(Object.keys(limitedBody).sort(), Object.keys(anonymousBody).sort());
    assert.equal(limitedBody.status, "if_eligible_email_sent");
    assert.equal(anonymousBody.retryLimited, false);
    assert.equal(anonymousBody.limitedBy, null);
    assert.equal(limitedBody.retryLimited, true);
    assert.equal(limitedBody.limitedBy, "address");
    // The wait is the address bucket's remaining window, not the browser's 60 seconds.
    assert.ok(
      limitedBody.retryAfterSeconds > 60 && limitedBody.retryAfterSeconds <= rule.windowSeconds,
      `retryAfterSeconds ${limitedBody.retryAfterSeconds}`
    );
    assert.equal(JSON.stringify(limitedBody).includes(email), false);
    const a = limited.cookies.get(EXOMEM_ACCESS_RECOVERY_COOKIE)!,
      b = anonymous.cookies.get(EXOMEM_ACCESS_RECOVERY_COOKIE)!;
    assert.equal(a.httpOnly, b.httpOnly);
    assert.equal(a.sameSite, b.sameSite);
    assert.equal(a.maxAge, b.maxAge);
    assert.equal(a.path, b.path);
    // No email carries this request's challenge, so the code already sent must still work: the
    // code route still receives the emailed challenge.
    assert.equal(limited.cookies.get("evermatter_magic_challenge"), undefined);
    assert.match(
      jar.header("/api/exomem/access/magic-link/code"),
      new RegExp(`evermatter_magic_challenge=${emailedChallenge}`)
    );
    const held = recovery.readAccessRecoveryReceipt(
      request("/api/exomem/access/start", {}, jar.header("/api/exomem/access/start"))
    );
    assert.equal(held?.challengeDigest, tokenDigest(emailedChallenge)!.toString("hex"));
    const outbox = await pool.query(
      "SELECT count(*)::int AS count FROM exomem_access_delivery_outbox JOIN exomem_access_tokens ON token_id=exomem_access_tokens.id JOIN exomem_users ON exomem_users.id=user_id WHERE exomem_users.email=$1",
      [email]
    );
    assert.equal(outbox.rows[0].count, 0);
  });
});
