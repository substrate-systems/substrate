// Measures the sign-in factor routes and the bearer-token lookup on generated 10,000-tenant
// data: statements issued per request and handler time (p50/p95), plus an optional
// base-schema comparison of the token lookup, an owner-session insert, the reset's session
// and factor-check cancel triggers, and the restart-block trigger's tenant write.
// Run under the test runner for the next/server `after` shim:
//   FACTOR_LOAD_DATABASE_URL=postgres://... node --import tsx --experimental-test-module-mocks \
//     --test scripts/measure-sign-in-factor-load.ts
// FACTOR_LOAD_BASE_DATABASE_URL + FACTOR_LOAD_BASE_WORKTREE enable the base comparison.

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { before, describe, it, mock } from "node:test";
import { Pool, type PoolClient } from "pg";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { Secret, TOTP } from "otpauth";
import type { ExomemSql } from "../src/lib/exomem-hosted/db";

const DATABASE_URL = process.env.FACTOR_LOAD_DATABASE_URL;
const BASE_DATABASE_URL = process.env.FACTOR_LOAD_BASE_DATABASE_URL;
const BASE_WORKTREE = process.env.FACTOR_LOAD_BASE_WORKTREE ?? "";
const REQUESTS = Number(process.env.FACTOR_LOAD_REQUESTS ?? "240");
const WARMUP = 12;
const ORIGIN = "https://app.example.test";
const HOST = "app.example.test";
const RESOURCE = "https://cloud.example.test/mcp/v1";

process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 9).toString("base64url");
process.env.EXOMEM_TOTP_SEED_KEYS = `k1:${Buffer.alloc(32, 5).toString("base64url")}`;
process.env.EXOMEM_SIGN_IN_FACTORS = "on";
process.env.EXOMEM_PASSKEY_RP_ID = "example.test";
process.env.EXOMEM_PUBLIC_BASE_URL = ORIGIN;

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const pad6 = (n: number) => String(n).padStart(6, "0");

function sessionToken(n: number): string {
  return `load-session-${pad6(n)}${"X".repeat(24)}`;
}
function csrfToken(n: number): string {
  return `load-csrf-${pad6(n)}${"W".repeat(24)}`;
}
const RUN_ID = randomBytes(6).toString("base64url");
function pendingToken(tag: string, i: number): string {
  return `iter-${tag}-${RUN_ID}-${pad6(i)}${"P".repeat(24)}`;
}
function accessToken(n: number, k: number): string {
  return `load-token-${n}-${k}`;
}
const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** A P-256 credential that answers WebAuthn as a browser would (mirrors the flows test's class). */
class SoftwarePasskey {
  readonly credentialId = randomBytes(16);
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter = 0;

  cosePublicKey(): Buffer {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const cose = new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Uint8Array.from(Buffer.from(jwk.x!, "base64url"))],
      [-3, Uint8Array.from(Buffer.from(jwk.y!, "base64url"))],
    ]);
    return Buffer.from(isoCBOR.encode(cose as Map<number, number | Uint8Array>));
  }

  private authenticatorData(extra: Buffer, flags: number): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const rpIdHash = createHash("sha256").update("example.test").digest();
    return Buffer.concat([rpIdHash, Buffer.from([flags]), counter, extra]);
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
  }

  register(options: { challenge: string }) {
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([
      Buffer.alloc(16),
      idLength,
      this.credentialId,
      Uint8Array.from(this.cosePublicKey()),
    ]);
    const authData = this.authenticatorData(attested, 0x01 | 0x04 | 0x40);
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"],
        ["attStmt", new Map<string, never>()],
        ["authData", Uint8Array.from(authData)],
      ])
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(this.clientData("webauthn.create", options.challenge)),
        attestationObject: b64url(attestationObject),
        transports: ["internal" as const],
      },
    };
  }

  assert(options: { challenge: string }) {
    this.counter += 1;
    const authData = this.authenticatorData(Buffer.alloc(0), 0x01 | 0x04);
    const clientData = this.clientData("webauthn.get", options.challenge);
    const signature = sign(
      "sha256",
      Buffer.concat([authData, createHash("sha256").update(clientData).digest()]),
      this.keys.privateKey
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
    };
  }
}

function totpCode(secret: Buffer): string {
  const buffer = secret.buffer.slice(secret.byteOffset, secret.byteOffset + secret.byteLength);
  const totp = new TOTP({ secret: new Secret({ buffer }), digits: 6, period: 30, algorithm: "SHA1" });
  return totp.generate({ timestamp: Date.now() });
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)]!;
}

type Row = {
  label: string;
  requests: number;
  countMedian: number;
  countMin: number;
  countMax: number;
  p50: number;
  p95: number;
  max: number;
  notes: string;
};

function report(row: Row): void {
  console.log(
    `RESULT\t${row.label}\tn=${row.requests}\tcount=${row.countMedian}[${row.countMin}-${row.countMax}]` +
      `\tp50=${row.p50.toFixed(1)}ms\tp95=${row.p95.toFixed(1)}ms\tmax=${row.max.toFixed(1)}ms${row.notes ? `\t${row.notes}` : ""}`
  );
}

describe("sign-in factor route load", { skip: !DATABASE_URL }, () => {
  const afterCallbacks: (() => Promise<void>)[] = [];
  const pool = new Pool({ connectionString: DATABASE_URL, max: 8 });
  let statements = 0;
  let counting = true;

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
  const counted: ExomemSql = async (strings, ...values) => {
    if (counting) statements += 1;
    return taggedSql(pool)(strings as TemplateStringsArray, ...(values as never[]));
  };
  async function interactiveTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      if (counting) statements += 1;
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const tx: ExomemSql = async (strings, ...values) => {
        if (counting) statements += 1;
        const text = (strings as readonly string[]).reduce(
          (query, part, index) => query + part + (index < values.length ? `$${index + 1}` : ""),
          ""
        );
        const result = await client.query(text, values);
        return { rows: result.rows, rowCount: result.rowCount ?? 0 };
      };
      const result = await callback(tx);
      if (counting) statements += 1;
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  let lib: {
    mintCeremonyChallenge: (
      p: "sign_in" | "second_step" | "registration" | "factor_check",
      b: string | null
    ) => { challenge: string };
    signInCodeForTokenDigest: (d: Buffer, purpose?: "sign_in" | "start" | "invitation" | "email_check") => string;
    sealTotpSecret: (s: Buffer, ids: { tenantId: string; authenticatorId: string }) => unknown;
    mintTotpSecret: () => Buffer;
    findCloudOAuthAccessToken: (d: Buffer, resources: string[]) => Promise<unknown>;
  };
  type Handler = (r: Request) => Promise<unknown>;
  const routes: Record<string, { POST?: Handler; GET?: Handler }> = {};

  type Tenant = { n: number; tenantId: string; userId: string; sessionId: string; pending: boolean; factorless: boolean };
  let factorTenants: Tenant[] = [];
  let factorlessTenants: Tenant[] = [];
  const passkeys = new Map<number, SoftwarePasskey>();
  const appSecrets = new Map<number, Buffer>();
  type Pending = { id: string; tenantN: number; tenantId: string; token: string };
  const pendingPasskey: Pending[] = [];
  const pendingApp: Pending[] = [];
  let standingPending: Pending;

  function request(
    path: string,
    input: { method?: string; body?: unknown; n?: number; pending?: string; ip?: string } = {}
  ): Request {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      origin: ORIGIN,
      host: HOST,
      "x-forwarded-for": input.ip ?? `10.${((input.n ?? 0) % 200) + 1}.${input.n ?? 0}.11`,
    };
    const cookies: string[] = [];
    if (input.n !== undefined) {
      cookies.push(`evermatter_session=${sessionToken(input.n)}`, `evermatter_csrf=${csrfToken(input.n)}`);
      headers["x-evermatter-csrf"] = csrfToken(input.n);
    }
    if (input.pending) cookies.push(`evermatter_sign_in_pending=${input.pending}`);
    if (cookies.length) headers.cookie = cookies.join("; ");
    return new Request(ORIGIN + path, {
      method: input.method ?? "POST",
      headers,
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
    });
  }

  async function flushDeferred(): Promise<void> {
    counting = false;
    try {
      while (afterCallbacks.length) await afterCallbacks.shift()!();
    } finally {
      counting = true;
    }
  }

  async function measure(
    label: string,
    prepare: (i: number) => Promise<Request>,
    invoke: Handler,
    notes = ""
  ): Promise<void> {
    for (let i = REQUESTS; i < REQUESTS + WARMUP; i++) {
      const warm = await prepare(i);
      counting = false;
      await invoke(warm);
      counting = true;
      await flushDeferred();
    }
    const times: number[] = [];
    const counts: number[] = [];
    for (let i = 0; i < REQUESTS; i++) {
      const req = await prepare(i);
      statements = 0;
      const started = performance.now();
      const response = (await invoke(req)) as { status?: number };
      times.push(performance.now() - started);
      counts.push(statements);
      await flushDeferred();
      if (response.status !== undefined && response.status >= 400) {
        let body = "";
        try {
          body = await (response as Response).text();
        } catch {
          body = "";
        }
        throw new Error(`${label} iteration ${i} answered ${response.status}: ${body}`);
      }
    }
    times.sort((a, b) => a - b);
    counts.sort((a, b) => a - b);
    report({
      label,
      requests: REQUESTS,
      countMedian: percentile(counts, 50),
      countMin: counts[0]!,
      countMax: counts[counts.length - 1]!,
      p50: percentile(times, 50),
      p95: percentile(times, 95),
      max: times[times.length - 1]!,
      notes,
    });
  }

  async function makePending(tag: string, i: number, tenant: Tenant): Promise<Pending> {
    const token = pendingToken(tag, i);
    const { rows } = await pool.query(
      `INSERT INTO exomem_sign_in_pending (tenant_id, secret_digest, expires_at)
       VALUES ($1, $2, now() + interval '9 minutes') RETURNING id`,
      [tenant.tenantId, sha256(token)]
    );
    return { id: rows[0]!.id as string, tenantN: tenant.n, tenantId: tenant.tenantId, token };
  }

  before(async () => {
    const nextServer = await import("next/server");
    mock.module("next/server", {
      namedExports: {
        NextRequest: nextServer.NextRequest,
        NextResponse: nextServer.NextResponse,
        after: (callback: () => Promise<void>) => {
          afterCallbacks.push(callback);
        },
      },
    });
    mock.module("@/lib/brevo", {
      namedExports: {
        sendTransactionalEmail: async () => ({ status: "sent" as const }),
      },
    });

    const db = await import("../src/lib/exomem-hosted/db");
    db.__setExomemSqlForTests(counted);
    db.__setExomemTransactionForTests(interactiveTransaction);
    const [challenge, security, totp, oauth] = await Promise.all([
      import("../src/lib/exomem-hosted/sign-in-challenge"),
      import("../src/lib/exomem-hosted/security"),
      import("../src/lib/exomem-hosted/totp"),
      import("../src/lib/exomem-hosted/cloud-oauth"),
    ]);
    lib = {
      mintCeremonyChallenge: challenge.mintCeremonyChallenge,
      signInCodeForTokenDigest: security.signInCodeForTokenDigest,
      sealTotpSecret: totp.sealTotpSecret,
      mintTotpSecret: totp.mintTotpSecret,
      findCloudOAuthAccessToken: oauth.findCloudOAuthAccessToken,
    };

    const names = [
      "factors",
      "factors/passkeys/options",
      "factors/passkeys",
      "factors/app",
      "factors/app/confirm",
      "factors/check/options",
      "factors/check/passkey",
      "factors/check/app",
      "factors/recommendation/dismiss",
      "factors/recovery/acknowledge",
      "factors/email-check",
      "factors/email-check/pass",
      "passkey/options",
      "passkey",
      "second-step",
      "second-step/passkey/options",
      "second-step/passkey",
      "second-step/app",
    ] as const;
    for (const name of names) {
      routes[name] = await import(`../src/app/api/exomem/access/${name}/route.ts`);
    }

    const { rows } = await pool.query<Tenant>(
      `SELECT n, tenant_id AS "tenantId", user_id AS "userId", session_id AS "sessionId", pending, factorless FROM load_map ORDER BY n`
    );
    factorTenants = rows.filter((row) => !row.pending && !row.factorless);
    factorlessTenants = rows.filter((row) => row.factorless);

    // Slices: [0,600) credentials for assertion flows, [600,1200) sealed apps,
    // [1200,1400) factor register actors trimmed to nine keys, [1600,2200) misc rotators,
    // [2400,2900) email-check actors. Pending rows live on the first two slices.
    const credActors = factorTenants.slice(0, 600);
    for (const actor of credActors) {
      const passkey = new SoftwarePasskey();
      const result = await pool.query(
        `UPDATE exomem_passkeys SET credential_id = $1, public_key = $2, sign_count = 0, algorithm = -7
         WHERE id = (SELECT id FROM exomem_passkeys WHERE tenant_id = $3 AND revoked_at IS NULL ORDER BY created_at ASC LIMIT 1)`,
        [passkey.credentialId, passkey.cosePublicKey(), actor.tenantId]
      );
      assert.equal(result.rowCount, 1, `credential install for tenant ${actor.n}`);
      passkeys.set(actor.n, passkey);
    }
    const appActors = factorTenants.slice(600, 1200);
    for (const actor of appActors) {
      const { rows: appRows } = await pool.query(
        `SELECT id FROM exomem_totp_authenticators WHERE tenant_id = $1 AND confirmed_at IS NOT NULL AND removed_at IS NULL`,
        [actor.tenantId]
      );
      const appId = appRows[0]!.id as string;
      const secret = lib.mintTotpSecret();
      await pool.query(`UPDATE exomem_totp_authenticators SET secret_envelope = $1::jsonb, consecutive_misses = 0, locked_at = NULL WHERE id = $2`, [
        JSON.stringify(lib.sealTotpSecret(secret, { tenantId: actor.tenantId, authenticatorId: appId })),
        appId,
      ]);
      appSecrets.set(actor.n, secret);
    }
    for (let i = 0; i < REQUESTS + WARMUP + 8; i++) {
      pendingPasskey.push(await makePending("pp", i, credActors[i % credActors.length]!));
      // The second-step TOTP consumes the tenant's current step, so its rows live on the
      // first half of the app slice; check_app measures the second half.
      pendingApp.push(await makePending("pa", i, appActors[i % 300]!));
    }
    standingPending = await makePending("standing", 0, credActors[0]!);

    for (const actor of factorlessTenants) {
      await pool.query(
        `UPDATE exomem_sessions SET authenticated_at = now(), sign_in_check_used_at = NULL WHERE id = $1`,
        [actor.sessionId]
      );
    }
    const extraPasskeyActors = factorTenants.slice(1200, 1400);
    for (const actor of extraPasskeyActors) {
      await pool.query(
        `UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'owner'
         WHERE id = (SELECT id FROM exomem_passkeys WHERE tenant_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC OFFSET 8 LIMIT 1)`,
        [actor.tenantId]
      );
      await pool.query(`UPDATE exomem_sessions SET factor_checked_at = now() WHERE id = $1`, [actor.sessionId]);
    }
  });

  it("measures every factor route and the token lookup", { timeout: 30 * 60 * 1000 }, async () => {
    const creds = factorTenants.slice(0, 600);
    const apps = factorTenants.slice(600, 1200);
    const misc = factorTenants.slice(1600, 2200);
    const sendActors = factorTenants.slice(2400, 2900);
    const at = (list: Tenant[], i: number) => list[i % list.length]!;

    await measure(
      "factors.read (GET /factors)",
      async (i) => request("/api/exomem/access/factors", { method: "GET", n: at(misc, i).n }),
      (r) => routes["factors"]!.GET!(r)
    );

    await measure(
      "factors.passkey_options",
      async (i) => request("/api/exomem/access/factors/passkeys/options", { n: at(misc, i).n, body: { kind: "passkey" } }),
      (r) => routes["factors/passkeys/options"]!.POST!(r)
    );

    const registerActors = factorlessTenants.slice(0, 240);
    await measure(
      "factors.passkey_add (first factor, mailbox proof)",
      async (i) => {
        const actor = registerActors[i % registerActors.length]!;
        // A re-run finds earlier passkeys on the tenant: refresh both proofs so either branch passes.
        await pool.query(
          `UPDATE exomem_sessions SET authenticated_at = now(), sign_in_check_used_at = NULL, factor_checked_at = now() WHERE id = $1`,
          [actor.sessionId]
        );
        const challenge = lib.mintCeremonyChallenge("registration", `owner:${actor.sessionId}`).challenge;
        return request("/api/exomem/access/factors/passkeys", {
          n: actor.n,
          body: { response: new SoftwarePasskey().register({ challenge }), kind: "passkey", name: "Load passkey" },
        });
      },
      (r) => routes["factors/passkeys"]!.POST!(r)
    );

    const addActors = factorTenants.slice(1200, 1400);
    await measure(
      "factors.passkey_add (nth factor, factor check)",
      async (i) => {
        const actor = addActors[i % addActors.length]!;
        if (i >= addActors.length) {
          // Revoke the newest non-actor credential so the tenant is back at nine.
          await pool.query(
            `UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'owner'
             WHERE id = (SELECT id FROM exomem_passkeys WHERE tenant_id = $1 AND revoked_at IS NULL AND credential_id <> $2
                         ORDER BY created_at DESC LIMIT 1)`,
            [actor.tenantId, passkeys.get(actor.n)?.credentialId ?? Buffer.alloc(0)]
          );
          await pool.query(`UPDATE exomem_sessions SET factor_checked_at = now() WHERE id = $1`, [actor.sessionId]);
        }
        const challenge = lib.mintCeremonyChallenge("registration", `owner:${actor.sessionId}`).challenge;
        return request("/api/exomem/access/factors/passkeys", {
          n: actor.n,
          body: { response: new SoftwarePasskey().register({ challenge }), kind: "security_key", name: "Load key" },
        });
      },
      (r) => routes["factors/passkeys"]!.POST!(r)
    );

    await measure(
      "passkey.options (sign-in)",
      async (i) => request("/api/exomem/access/passkey/options", { ip: `10.200.${i % 64}.5` }),
      (r) => routes["passkey/options"]!.POST!(r)
    );

    await measure(
      "passkey.sign_in",
      async (i) => {
        const actor = at(creds, i);
        const challenge = lib.mintCeremonyChallenge("sign_in", null).challenge;
        return request("/api/exomem/access/passkey", {
          body: { response: passkeys.get(actor.n)!.assert({ challenge }) },
          ip: `10.201.${i % 64}.9`,
        });
      },
      (r) => routes["passkey"]!.POST!(r)
    );

    await measure(
      "second_step.passkey_options",
      async (i) =>
        request("/api/exomem/access/second-step/passkey/options", {
          pending: standingPending.token,
          ip: `10.202.${i % 64}.3`,
        }),
      (r) => routes["second-step/passkey/options"]!.POST!(r)
    );

    await measure(
      "second_step.passkey",
      async (i) => {
        const pending = pendingPasskey[i % pendingPasskey.length]!;
        const challenge = lib.mintCeremonyChallenge("second_step", `pending:${pending.id}`).challenge;
        return request("/api/exomem/access/second-step/passkey", {
          pending: pending.token,
          body: { response: passkeys.get(pending.tenantN)!.assert({ challenge }) },
          ip: `10.203.${i % 64}.7`,
        });
      },
      (r) => routes["second-step/passkey"]!.POST!(r)
    );

    await measure(
      "second_step.app",
      async (i) => {
        const pending = pendingApp[i % pendingApp.length]!;
        return request("/api/exomem/access/second-step/app", {
          pending: pending.token,
          body: { code: totpCode(appSecrets.get(pending.tenantN)!) },
          ip: `10.204.${i % 64}.1`,
        });
      },
      (r) => routes["second-step/app"]!.POST!(r)
    );

    await measure(
      "second_step.read (GET /second-step)",
      async () => request("/api/exomem/access/second-step", { method: "GET", pending: standingPending.token }),
      (r) => routes["second-step"]!.GET!(r)
    );

    await measure(
      "factors.check_options",
      async (i) => request("/api/exomem/access/factors/check/options", { n: at(creds, i).n }),
      (r) => routes["factors/check/options"]!.POST!(r)
    );

    await measure(
      "factors.check_passkey",
      async (i) => {
        const actor = at(creds, i);
        const challenge = lib.mintCeremonyChallenge("factor_check", `owner:${actor.sessionId}`).challenge;
        return request("/api/exomem/access/factors/check/passkey", {
          n: actor.n,
          body: { response: passkeys.get(actor.n)!.assert({ challenge }) },
        });
      },
      (r) => routes["factors/check/passkey"]!.POST!(r)
    );

    const checkAppActors = apps.slice(300, 600);
    await measure(
      "factors.check_app",
      async (i) => {
        const actor = at(checkAppActors, i);
        return request("/api/exomem/access/factors/check/app", { n: actor.n, body: { code: totpCode(appSecrets.get(actor.n)!) } });
      },
      (r) => routes["factors/check/app"]!.POST!(r)
    );

    const enrolActors = factorlessTenants.slice(40, factorlessTenants.length);
    await measure(
      "factors.app_enrol",
      async (i) => request("/api/exomem/access/factors/app", { n: at(enrolActors, i).n }),
      (r) => routes["factors/app"]!.POST!(r)
    );

    const confirmActors = factorlessTenants.slice(0, 270);
    await measure(
      "factors.app_confirm (first factor, mailbox proof)",
      async (i) => {
        const actor = confirmActors[i % confirmActors.length]!;
        // Re-runs find a confirmed app from earlier iterations: removing any live row reopens the slot.
        await pool.query(
          `UPDATE exomem_totp_authenticators SET removed_at = now() WHERE tenant_id = $1 AND removed_at IS NULL`,
          [actor.tenantId]
        );
        // A registered actor now holds a factor and needs the check; an unregistered one
        // needs the mailbox proof. Refreshing both keeps each iteration on a valid proof.
        await pool.query(
          `UPDATE exomem_sessions SET authenticated_at = now(), sign_in_check_used_at = NULL, factor_checked_at = now() WHERE id = $1`,
          [actor.sessionId]
        );
        const secret = lib.mintTotpSecret();
        const appId = randomUUID();
        await pool.query(
          `INSERT INTO exomem_totp_authenticators (id, tenant_id, secret_envelope, expires_at)
           VALUES ($1, $2, $3::jsonb, now() + interval '10 minutes')`,
          [appId, actor.tenantId, JSON.stringify(lib.sealTotpSecret(secret, { tenantId: actor.tenantId, authenticatorId: appId }))]
        );
        return request("/api/exomem/access/factors/app/confirm", {
          n: actor.n,
          body: { code: totpCode(secret), authenticatorId: appId },
        });
      },
      (r) => routes["factors/app/confirm"]!.POST!(r)
    );

    await measure(
      "factors.recommendation_dismiss",
      async (i) => request("/api/exomem/access/factors/recommendation/dismiss", { n: at(misc, i).n }),
      (r) => routes["factors/recommendation/dismiss"]!.POST!(r)
    );

    await measure(
      "factors.recovery_acknowledge",
      async (i) => request("/api/exomem/access/factors/recovery/acknowledge", { n: at(misc, i).n }),
      (r) => routes["factors/recovery/acknowledge"]!.POST!(r)
    );

    await measure(
      "factors.email_check_send",
      async (i) => request("/api/exomem/access/factors/email-check", { n: at(sendActors, i).n }),
      (r) => routes["factors/email-check"]!.POST!(r),
      "deferred dispatch excluded"
    );

    await measure(
      "factors.email_check_pass",
      async (i) => {
        const actor = at(sendActors, i);
        const digest = randomBytes(32);
        await pool.query(
          `INSERT INTO exomem_session_email_checks (session_id, code_digest, expires_at) VALUES ($1, $2, now() + interval '15 minutes')`,
          [actor.sessionId, digest]
        );
        return request("/api/exomem/access/factors/email-check/pass", {
          n: actor.n,
          body: { code: lib.signInCodeForTokenDigest(digest, "email_check") },
        });
      },
      (r) => routes["factors/email-check/pass"]!.POST!(r)
    );

    {
      const times: number[] = [];
      const counts: number[] = [];
      for (let i = 0; i < 30; i++) {
        counting = false;
        await lib.findCloudOAuthAccessToken(sha256(accessToken(i + 5, 0)), [RESOURCE]);
        counting = true;
      }
      for (let i = 0; i < REQUESTS; i++) {
        const actor = factorTenants[i % factorTenants.length]!;
        statements = 0;
        const started = performance.now();
        await lib.findCloudOAuthAccessToken(sha256(accessToken(actor.n, i % 4)), [RESOURCE]);
        times.push(performance.now() - started);
        counts.push(statements);
      }
      times.sort((a, b) => a - b);
      counts.sort((a, b) => a - b);
      report({
        label: "token_lookup (findCloudOAuthAccessToken)",
        requests: REQUESTS,
        countMedian: percentile(counts, 50),
        countMin: counts[0]!,
        countMax: counts[counts.length - 1]!,
        p50: percentile(times, 50),
        p95: percentile(times, 95),
        max: times[times.length - 1]!,
        notes: "1 UNION statement, joins 6 tables",
      });
    }
  });

  it("compares token lookup and owner-session insert against base", { skip: !BASE_DATABASE_URL || !BASE_WORKTREE, timeout: 30 * 60 * 1000 }, async () => {
    const basePool = new Pool({ connectionString: BASE_DATABASE_URL, max: 4 });
    const baseDb = await import(pathToFileURL(join(BASE_WORKTREE, "src/lib/exomem-hosted/db.ts")).href);
    const baseOauth = await import(pathToFileURL(join(BASE_WORKTREE, "src/lib/exomem-hosted/cloud-oauth.ts")).href);
    let baseStatements = 0;
    baseDb.__setExomemSqlForTests(async (strings: TemplateStringsArray, ...values: never[]) => {
      baseStatements += 1;
      return taggedSql(basePool)(strings, ...values);
    });

    const { rows: baseTenants } = await basePool.query(
      `SELECT n, tenant_id AS "tenantId", user_id AS "userId" FROM load_map WHERE NOT pending ORDER BY n`
    );
    const insertMain = (tenant: Tenant) =>
      pool.query(
        `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
         VALUES ($1, $2, $3, $4, now() + interval '7 days', now(), ARRAY['email_code','passkey'])`,
        [tenant.userId, tenant.tenantId, randomBytes(32), randomBytes(32)]
      );
    const insertBase = (tenant: Tenant) =>
      basePool.query(
        `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '7 days')`,
        [tenant.userId, tenant.tenantId, randomBytes(32), randomBytes(32)]
      );

    const RUNS = 7;
    const PER_RUN = 40;
    const summarize = (runs: number[][]) => {
      const medians = runs.map((run) => percentile(run, 50)).sort((a, b) => a - b);
      const all = runs.flat().sort((a, b) => a - b);
      const counts = runs.flatMap((run) => (run as unknown as { counts: number[] }).counts).sort((a, b) => a - b);
      return {
        median: percentile(medians, 50),
        spread: [medians[0]!, medians[medians.length - 1]!],
        p95: percentile(all, 95),
        countMedian: counts.length ? percentile(counts, 50) : 0,
      };
    };
    for (const op of ["token_lookup", "session_insert"] as const) {
      const baseRuns: number[][] = [];
      const mainRuns: number[][] = [];
      // Warm both sides once so the first run is not an outlier.
      if (op === "token_lookup") {
        for (let i = 0; i < 20; i++) {
          await baseOauth.findCloudOAuthAccessToken(sha256(accessToken(i + 5, 0)), [RESOURCE]);
          await lib.findCloudOAuthAccessToken(sha256(accessToken(i + 5, 0)), [RESOURCE]);
        }
      } else {
        for (let i = 0; i < 10; i++) {
          await insertBase(baseTenants[i]!);
          await insertMain(factorTenants[i]!);
        }
      }
      for (let run = 0; run < RUNS; run++) {
        const order: ("base" | "main")[] = run % 2 === 0 ? ["base", "main"] : ["main", "base"];
        for (const side of order) {
          const times: number[] = [];
          const sideCounts: number[] = [];
          for (let i = 0; i < PER_RUN; i++) {
            const tenant = (side === "base" ? baseTenants : factorTenants)[(run * PER_RUN + i) % 2000]!;
            statements = 0;
            baseStatements = 0;
            const started = performance.now();
            if (op === "token_lookup") {
              if (side === "base") {
                await baseOauth.findCloudOAuthAccessToken(sha256(accessToken(tenant.n, i % 4)), [RESOURCE]);
              } else {
                await lib.findCloudOAuthAccessToken(sha256(accessToken(tenant.n, i % 4)), [RESOURCE]);
              }
            } else if (side === "base") {
              await insertBase(tenant);
            } else {
              await insertMain(tenant);
            }
            times.push(performance.now() - started);
            sideCounts.push(side === "base" ? baseStatements : statements);
          }
          times.sort((a, b) => a - b);
          const runWithCounts = Object.assign(times, { counts: sideCounts });
          (side === "base" ? baseRuns : mainRuns).push(runWithCounts);
        }
      }
      const b = summarize(baseRuns);
      const m = summarize(mainRuns);
      console.log(
        `COMPARE\t${op}\tbase median=${b.median.toFixed(2)}ms spread=[${b.spread[0].toFixed(2)}..${b.spread[1].toFixed(2)}] p95=${b.p95.toFixed(2)} count=${b.countMedian}` +
          `\tmain median=${m.median.toFixed(2)}ms spread=[${m.spread[0].toFixed(2)}..${m.spread[1].toFixed(2)}] p95=${m.p95.toFixed(2)} count=${m.countMedian}` +
          `\tdelta=${(m.median - b.median).toFixed(2)}ms`
      );
    }

    // The reset's cancel triggers (0116): the same session insert on a tenant holding a
    // waiting reset must find and end the row. Measured on the main schema against the
    // insert that finds no reset, alternating so drift hits both sides alike.
    const insertFactor = (tenant: Tenant) =>
      pool.query(
        `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
         VALUES ($1, $2, $3, $4, now() + interval '7 days', now(), ARRAY['email_code','passkey'])`,
        [tenant.userId, tenant.tenantId, randomBytes(32), randomBytes(32)]
      );
    const armReset = (tenant: Tenant) =>
      pool.query(
        `INSERT INTO exomem_sign_in_resets (tenant_id, due_at, closes_at)
         VALUES ($1, now() + interval '168 hours', now() + interval '336 hours')`,
        [tenant.tenantId]
      );
    const endReset = (tenant: Tenant) =>
      pool.query(
        `UPDATE exomem_sign_in_resets SET state = 'expired', ended_at = now() WHERE tenant_id = $1 AND state = 'waiting'`,
        [tenant.tenantId]
      );
    {

      const cancelRuns: number[][] = [];
      const idleRuns: number[][] = [];
      for (let run = 0; run < RUNS; run++) {
        const timesC: number[] = [];
        const timesI: number[] = [];
        for (let i = 0; i < PER_RUN; i++) {
          const tenant = factorTenants[(run * PER_RUN + i) % factorTenants.length]!;
          let started = performance.now();
          if (run % 2 === 1) {
            await armReset(tenant);
            await insertFactor(tenant);
            timesC.push(performance.now() - started);
            await endReset(tenant);
            started = performance.now();
            await insertFactor(tenant);
            timesI.push(performance.now() - started);
          } else {
            await insertFactor(tenant);
            timesI.push(performance.now() - started);
            await armReset(tenant);
            started = performance.now();
            await insertFactor(tenant);
            timesC.push(performance.now() - started);
            await endReset(tenant);
          }
        }
        timesI.sort((a, b) => a - b);
        timesC.sort((a, b) => a - b);
        idleRuns.push(timesI);
        cancelRuns.push(timesC);
      }
      const idle = summarize(idleRuns);
      const cancel = summarize(cancelRuns);
      console.log(
        `COMPARE\tsession_insert_cancel_trigger\tno-reset median=${idle.median.toFixed(2)}ms spread=[${idle.spread[0].toFixed(2)}..${idle.spread[1].toFixed(2)}] p95=${idle.p95.toFixed(2)}` +
          `\twaiting-reset median=${cancel.median.toFixed(2)}ms spread=[${cancel.spread[0].toFixed(2)}..${cancel.spread[1].toFixed(2)}] p95=${cancel.p95.toFixed(2)}` +
          `\tdelta=${(cancel.median - idle.median).toFixed(2)}ms`
      );
    }

    // The factor-check cancel trigger (0116): a session's `factor_checked_at` update on a
    // tenant holding a waiting reset must find and end the row; on a tenant without one the
    // trigger's probe misses. Measured like the session insert above.
    {
      const factorCheck = (tenant: Tenant) =>
        pool.query(`UPDATE exomem_sessions SET factor_checked_at = now() WHERE id = $1`, [tenant.sessionId]);
      const cancelRuns: number[][] = [];
      const idleRuns: number[][] = [];
      for (let run = 0; run < RUNS; run++) {
        const timesC: number[] = [];
        const timesI: number[] = [];
        for (let i = 0; i < PER_RUN; i++) {
          const tenant = factorTenants[(run * PER_RUN + i) % factorTenants.length]!;
          let started = performance.now();
          if (run % 2 === 1) {
            await armReset(tenant);
            await factorCheck(tenant);
            timesC.push(performance.now() - started);
            started = performance.now();
            await factorCheck(tenant);
            timesI.push(performance.now() - started);
          } else {
            await factorCheck(tenant);
            timesI.push(performance.now() - started);
            await armReset(tenant);
            started = performance.now();
            await factorCheck(tenant);
            timesC.push(performance.now() - started);
          }
        }
        timesI.sort((a, b) => a - b);
        timesC.sort((a, b) => a - b);
        idleRuns.push(timesI);
        cancelRuns.push(timesC);
      }
      const idle = summarize(idleRuns);
      const cancel = summarize(cancelRuns);
      console.log(
        `COMPARE\tfactor_check_update_trigger\tno-reset median=${idle.median.toFixed(2)}ms spread=[${idle.spread[0].toFixed(2)}..${idle.spread[1].toFixed(2)}] p95=${idle.p95.toFixed(2)}` +
          `\twaiting-reset median=${cancel.median.toFixed(2)}ms spread=[${cancel.spread[0].toFixed(2)}..${cancel.spread[1].toFixed(2)}] p95=${cancel.p95.toFixed(2)}` +
          `\tdelta=${(cancel.median - idle.median).toFixed(2)}ms`
      );
    }

    // The restart-block trigger (0116): ending a reset with an owner-proved reason updates the
    // tenant row through the block trigger; ending it with `lock` does not. The delta between
    // the two UPDATEs is that tenant write.
    {
      const cancelWith = (tenant: Tenant, reason: string) =>
        pool.query(
          `UPDATE exomem_sign_in_resets SET state = 'cancelled', cancel_reason = $2, ended_at = now()
           WHERE tenant_id = $1 AND state = 'waiting'`,
          [tenant.tenantId, reason]
        );
      const provedRuns: number[][] = [];
      const lockRuns: number[][] = [];
      for (let run = 0; run < RUNS; run++) {
        const timesP: number[] = [];
        const timesL: number[] = [];
        for (let i = 0; i < PER_RUN; i++) {
          const tenant = factorTenants[(run * PER_RUN + i) % factorTenants.length]!;
          let started = performance.now();
          if (run % 2 === 1) {
            await armReset(tenant);
            await cancelWith(tenant, "app_code");
            timesP.push(performance.now() - started);
            await armReset(tenant);
            started = performance.now();
            await cancelWith(tenant, "lock");
            timesL.push(performance.now() - started);
          } else {
            await armReset(tenant);
            await cancelWith(tenant, "lock");
            timesL.push(performance.now() - started);
            await armReset(tenant);
            started = performance.now();
            await cancelWith(tenant, "app_code");
            timesP.push(performance.now() - started);
          }
        }
        timesP.sort((a, b) => a - b);
        timesL.sort((a, b) => a - b);
        provedRuns.push(timesP);
        lockRuns.push(timesL);
      }
      const lock = summarize(lockRuns);
      const proved = summarize(provedRuns);
      console.log(
        `COMPARE\tblock_trigger_tenant_update\tlock median=${lock.median.toFixed(2)}ms spread=[${lock.spread[0].toFixed(2)}..${lock.spread[1].toFixed(2)}] p95=${lock.p95.toFixed(2)}` +
          `\towner-proved median=${proved.median.toFixed(2)}ms spread=[${proved.spread[0].toFixed(2)}..${proved.spread[1].toFixed(2)}] p95=${proved.p95.toFixed(2)}` +
          `\tdelta=${(proved.median - lock.median).toFixed(2)}ms`
      );
    }
    await basePool.end();
  });
});
