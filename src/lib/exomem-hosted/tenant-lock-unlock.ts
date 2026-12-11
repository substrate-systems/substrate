/** Tenant-lock unlock ceremonies, the password-check budget and lock status. */

import { createHash, randomBytes } from "node:crypto";
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { verifyEd25519 } from "./ed25519-verify";
import { exomemErrors } from "./errors";
import { passwordCheckMessage, prfEvalInput } from "./lock-formats";
import { withPasskeyAssertion } from "./passkeys";
import { mintCeremonyChallenge } from "./sign-in-challenge";
import { lockFactorAccount, type FactorActor } from "./sign-in-factor-state";
import { signInFactorSettings } from "./sign-in-factor-settings";
import {
  tenantLockPasskeyPolicy,
  tenantLockPasswordBudget,
  tenantLockPasswordFloorGuesses,
  tenantLockWaitHours,
} from "./tenant-lock-config";
import { passkeyEnrolmentVerdict } from "./tenant-lock-passkey-policy";
import { lockAppRefusal, type LockAppCodes } from "./tenant-lock-totp";
import { queueTenantLockNotice } from "./tenant-lock-notices";
import { readLiveTenantLockWait } from "./tenant-lock-waits";
import {
  digestLockChallenge,
  ownedCell,
  requireEnrolmentFinished,
  requireLockActor,
} from "./tenant-lock";

const PASSWORD_CHALLENGE_LIFETIME_MS = 5 * 60_000;
const EMPTY_ARGUMENT_HASH = createHash("sha256").update("").digest();
const CEREMONY_TIMEOUT_MS = 5 * 60 * 1000;

type OwnerActor = Extract<FactorActor, { kind: "owner" }>;

/** A bad wait setting refuses the wait's start; it must not take the unlock screens down too. */
function waitHoursOrNull(): number | null {
  try {
    return tenantLockWaitHours();
  } catch {
    return null;
  }
}

export function lockPasskeyBinding(actor: OwnerActor, cellId: string): string {
  return `owner:${actor.sessionId}:lock:${cellId}`;
}

type WrapSecretRow = {
  wrap_id: string;
  ciphertext: Buffer;
  key_check_value: Buffer;
  root_key_version: number;
};

function servedWrap(row: WrapSecretRow) {
  return {
    wrapId: row.wrap_id,
    wrap: row.ciphertext.toString("base64url"),
    keyCheckValue: row.key_check_value.toString("base64url"),
    rootKeyVersion: row.root_key_version,
  };
}

/** WebAuthn options for a passkey unlock, or for the second assertion of a passkey wrap enrolment. */
export async function passkeyUnlockOptions(
  actor: FactorActor,
  input: {
    cellId: string;
    purpose: "unlock" | "enrol";
    credentialId?: string | null;
    browser?: string | null;
  }
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  const settings = signInFactorSettings();
  if (!settings.passkeysOffered || !settings.rpId) throw exomemErrors.passkeysUnavailable();
  const credentials: { id: string; transports: AuthenticatorTransport[]; prfInput?: string }[] =
    await withExomemTransaction(async (tx) => {
      const { account } = await lockFactorAccount(tx, actor);
      requireEnrolmentFinished(account);
      if (input.purpose === "enrol") {
        if (typeof input.credentialId !== "string" || input.credentialId.length === 0)
          throw exomemErrors.invalidRequest();
        const credential = Buffer.from(input.credentialId, "base64url");
        const active = await tx`
        /* exomem:tenant-lock-enrol-passkey-option */
        SELECT credential_id, aaguid::text AS aaguid, attachment, transports FROM exomem_passkeys
        WHERE tenant_id = ${actor.tenantId}::uuid AND credential_id = ${credential} AND revoked_at IS NULL
      `;
        const row = active.rows[0] as
          | {
              credential_id: Buffer;
              aaguid: string;
              attachment: string | null;
              transports: string[];
            }
          | undefined;
        if (!row) throw exomemErrors.notFound();
        const verdict = passkeyEnrolmentVerdict(
          { aaguid: row.aaguid, attachment: row.attachment, transports: row.transports },
          input.browser ?? null,
          tenantLockPasskeyPolicy()
        );
        if (verdict.verdict === "denied") throw exomemErrors.passkeyDenied(verdict.reason);
        return [
          {
            id: row.credential_id.toString("base64url"),
            transports: row.transports as AuthenticatorTransport[],
          },
        ];
      }
      const wrapped = await tx`
      /* exomem:tenant-lock-unlock-passkey-options */
      SELECT wrap.credential_id, wrap.prf_salt, passkey.transports
      FROM exomem_tenant_lock_wraps AS wrap
      JOIN exomem_passkeys AS passkey ON passkey.credential_id = wrap.credential_id AND passkey.revoked_at IS NULL
      WHERE wrap.cell_id = ${input.cellId} AND wrap.tenant_id = ${actor.tenantId}::uuid AND wrap.method = 'prf_passkey'
      ORDER BY wrap.created_at
    `;
      if (wrapped.rows.length === 0) throw exomemErrors.notFound();
      return (
        wrapped.rows as { credential_id: Buffer; prf_salt: Buffer; transports: string[] }[]
      ).map((row) => ({
        id: row.credential_id.toString("base64url"),
        transports: row.transports as AuthenticatorTransport[],
        prfInput: Buffer.from(prfEvalInput(row.prf_salt)).toString("base64url"),
      }));
    });
  const { challenge } = mintCeremonyChallenge(
    "lock_unlock",
    lockPasskeyBinding(actor, input.cellId)
  );
  const options = await generateAuthenticationOptions({
    rpID: settings.rpId,
    challenge: Uint8Array.from(Buffer.from(challenge, "base64url")),
    timeout: CEREMONY_TIMEOUT_MS,
    allowCredentials: credentials.map((credential) => ({
      id: credential.id,
      transports: credential.transports,
    })),
    userVerification: "required",
  });
  if (input.purpose === "unlock") {
    const evalByCredential = Object.fromEntries(
      credentials.map((credential) => [
        credential.id,
        {
          first: (credential as { prfInput?: string }).prfInput ?? "",
        },
      ])
    );
    options.extensions = { ...(options.extensions ?? {}), prf: { evalByCredential } } as never;
  }
  return options;
}

/** Lists active sign-in passkeys with their tenant-lock enrolment verdicts, without a challenge. */
export async function passkeyEnrolmentCandidates(
  actor: FactorActor,
  input: { cellId: string; browser?: string | null }
): Promise<{ credentialId: string; verdict: "denied" | "untested" | "ok"; reason?: string }[]> {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  return withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    const found = await tx`
      /* exomem:tenant-lock-passkey-enrolment-candidates */
      SELECT credential_id, aaguid::text AS aaguid, attachment, transports
      FROM exomem_passkeys
      WHERE tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL
      ORDER BY created_at
    `;
    const policy = tenantLockPasskeyPolicy();
    return (
      found.rows as {
        credential_id: Buffer;
        aaguid: string;
        attachment: string | null;
        transports: string[];
      }[]
    ).map((row) => {
      const verdict = passkeyEnrolmentVerdict(
        { aaguid: row.aaguid, attachment: row.attachment, transports: row.transports },
        input.browser ?? null,
        policy
      );
      return {
        credentialId: row.credential_id.toString("base64url"),
        verdict: verdict.verdict,
        ...(verdict.verdict === "denied" ? { reason: verdict.reason } : {}),
      };
    });
  });
}

/** Serves one passkey wrap after a fresh user-verified assertion from its credential. */
export async function unlockWithPasskey(
  actor: FactorActor,
  input: { cellId: string; response: AuthenticationResponseJSON } & LockAppCodes
) {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  const prf = input.response.clientExtensionResults?.prf as { results?: unknown } | undefined;
  if (prf && Object.hasOwn(prf, "results")) throw exomemErrors.factorRefused();
  const settings = signInFactorSettings();
  const outcome = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    return withPasskeyAssertion(
      {
        response: input.response,
        purpose: "lock_unlock",
        binding: lockPasskeyBinding(actor, input.cellId),
        tenantId: actor.tenantId,
        requireUserVerification: true,
        settings,
      },
      async (sameTx, passkey) => {
        // Returned, not thrown: the app's counted try commits with the transaction.
        const appRefusal = await lockAppRefusal(sameTx, account, input, actor);
        if (appRefusal) return { appRefusal };
        const found = await sameTx`
          /* exomem:tenant-lock-serve-passkey-wrap */
          SELECT wrap.wrap_id, wrap.ciphertext, keys.key_check_value, keys.root_key_version
          FROM exomem_tenant_lock_wraps AS wrap
          JOIN exomem_tenant_lock_keys AS keys ON keys.cell_id = wrap.cell_id AND keys.tenant_id = wrap.tenant_id
          WHERE wrap.cell_id = ${input.cellId} AND wrap.tenant_id = ${actor.tenantId}::uuid
            AND wrap.method = 'prf_passkey' AND wrap.credential_id = ${passkey.credential_id}
        `;
        const row = found.rows[0] as WrapSecretRow | undefined;
        if (!row) throw exomemErrors.notFound();
        return { served: servedWrap(row) };
      },
      { inTransaction: tx }
    );
  });
  if ("appRefusal" in outcome) throw outcome.appRefusal;
  return outcome.served;
}

/** Issues the one-use password-check challenge and the stored KDF parameters, never the check key. */
export async function issuePasswordChallenge(actor: FactorActor, input: { cellId: string }) {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  return withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    const found = await tx`
      /* exomem:tenant-lock-password-parameters */
      SELECT password_salt, argon2_memory_kib, argon2_iterations, argon2_parallelism
      FROM exomem_tenant_lock_wraps
      WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid AND method = 'password'
    `;
    const row = found.rows[0] as
      | {
          password_salt: Buffer;
          argon2_memory_kib: number;
          argon2_iterations: number;
          argon2_parallelism: number;
        }
      | undefined;
    if (!row) throw exomemErrors.notFound();
    const challenge = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + PASSWORD_CHALLENGE_LIFETIME_MS);
    await tx`
      /* exomem:tenant-lock-issue-password-challenge */
      INSERT INTO exomem_tenant_lock_challenges (
        challenge_digest, tenant_id, session_id, cell_id, operation, argument_hash, expires_at
      ) VALUES (
        ${digestLockChallenge(challenge)}, ${actor.tenantId}::uuid, ${actor.sessionId}::uuid,
        ${input.cellId}, 'password_unlock', ${EMPTY_ARGUMENT_HASH}, ${expiresAt}
      )
    `;
    return {
      challenge,
      expiresAt: expiresAt.toISOString(),
      salt: row.password_salt.toString("base64url"),
      memoryKiB: row.argon2_memory_kib,
      iterations: row.argon2_iterations,
      parallelism: row.argon2_parallelism,
    };
  });
}

type FailureRow = {
  failures: number;
  window_started_at: Date | null;
  paused_until: Date | null;
  notice_queued_at: Date | null;
};

async function spendPasswordCheckUnit(
  tenantId: string,
  cellId: string,
  budget: number
): Promise<FailureRow | null> {
  const { rows } = await executeExomemSql`
    /* exomem:tenant-lock-spend-password-unit */
    INSERT INTO exomem_tenant_lock_password_failures (
      tenant_id, cell_id, window_started_at, failures, paused_until, notice_queued_at, updated_at
    ) VALUES (
      ${tenantId}::uuid, ${cellId}, now(), 1, NULL, NULL, now()
    )
    ON CONFLICT (tenant_id) DO UPDATE SET
      cell_id = EXCLUDED.cell_id,
      window_started_at = CASE
        WHEN exomem_tenant_lock_password_failures.window_started_at IS NULL
          OR exomem_tenant_lock_password_failures.window_started_at <= now() - interval '24 hours'
        THEN now() ELSE exomem_tenant_lock_password_failures.window_started_at END,
      failures = CASE
        WHEN exomem_tenant_lock_password_failures.window_started_at IS NULL
          OR exomem_tenant_lock_password_failures.window_started_at <= now() - interval '24 hours'
        THEN 1 ELSE exomem_tenant_lock_password_failures.failures + 1 END,
      paused_until = CASE
        WHEN exomem_tenant_lock_password_failures.window_started_at IS NULL
          OR exomem_tenant_lock_password_failures.window_started_at <= now() - interval '24 hours'
        THEN NULL ELSE exomem_tenant_lock_password_failures.paused_until END,
      notice_queued_at = CASE
        WHEN exomem_tenant_lock_password_failures.window_started_at IS NULL
          OR exomem_tenant_lock_password_failures.window_started_at <= now() - interval '24 hours'
        THEN NULL ELSE exomem_tenant_lock_password_failures.notice_queued_at END,
      updated_at = now()
    WHERE exomem_tenant_lock_password_failures.window_started_at IS NULL
      OR exomem_tenant_lock_password_failures.window_started_at <= now() - interval '24 hours'
      OR exomem_tenant_lock_password_failures.failures < ${budget}
    RETURNING failures, window_started_at, paused_until, notice_queued_at
  `;
  return (rows[0] as FailureRow | undefined) ?? null;
}

async function passwordPausedRetryAt(tenantId: string): Promise<Date> {
  const { rows } = await executeExomemSql`
    /* exomem:tenant-lock-password-paused-retry */
    SELECT window_started_at + interval '24 hours' AS retry_at
    FROM exomem_tenant_lock_password_failures WHERE tenant_id = ${tenantId}::uuid
  `;
  const retryAt = rows[0]?.retry_at;
  return retryAt instanceof Date ? retryAt : new Date(Date.now() + 24 * 60 * 60 * 1000);
}

async function consumePasswordChallenge(
  tx: ExomemSql,
  actor: OwnerActor,
  cellId: string,
  challenge: string
): Promise<Buffer> {
  const bytes = Buffer.from(challenge, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== challenge)
    throw exomemErrors.factorRefused();
  const consumed = await tx`
    /* exomem:tenant-lock-consume-password-challenge */
    UPDATE exomem_tenant_lock_challenges SET consumed_at = now()
    WHERE challenge_digest = ${digestLockChallenge(challenge)}
      AND tenant_id = ${actor.tenantId}::uuid
      AND session_id = ${actor.sessionId}::uuid
      AND cell_id = ${cellId}
      AND operation = 'password_unlock'
      AND argument_hash = ${EMPTY_ARGUMENT_HASH}
      AND expires_at > now()
      AND consumed_at IS NULL
    RETURNING challenge_digest
  `;
  if (consumed.rows.length !== 1) throw exomemErrors.factorRefused();
  return bytes;
}

/** Verifies one password-check signature and serves its wrap only on success. */
export async function unlockWithPassword(
  actor: FactorActor,
  input: { cellId: string; challenge: string; signature: string } & LockAppCodes
): Promise<{ wrapId: string; wrap: string; keyCheckValue: string; rootKeyVersion: number }> {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  if (typeof input.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(input.signature))
    throw exomemErrors.factorRefused();
  const budget = tenantLockPasswordBudget();
  const spent = await spendPasswordCheckUnit(actor.tenantId, input.cellId, budget);
  if (!spent)
    throw exomemErrors.tenantLockPasswordPaused(await passwordPausedRetryAt(actor.tenantId));
  const outcome = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    const challenge = await consumePasswordChallenge(tx, actor, input.cellId, input.challenge);
    const found = await tx`
      /* exomem:tenant-lock-read-password-wrap */
      SELECT wrap.wrap_id, wrap.ciphertext, wrap.check_public_key, keys.key_check_value, keys.root_key_version
      FROM exomem_tenant_lock_wraps AS wrap
      JOIN exomem_tenant_lock_keys AS keys ON keys.cell_id = wrap.cell_id AND keys.tenant_id = wrap.tenant_id
      WHERE wrap.cell_id = ${input.cellId} AND wrap.tenant_id = ${actor.tenantId}::uuid AND wrap.method = 'password'
    `;
    const row = found.rows[0] as (WrapSecretRow & { check_public_key: Buffer }) | undefined;
    if (!row) throw exomemErrors.notFound();
    const valid = verifyEd25519(
      row.check_public_key,
      passwordCheckMessage(challenge, input.cellId),
      Buffer.from(input.signature, "base64url")
    );
    if (valid) {
      await tx`
        /* exomem:tenant-lock-return-password-unit */
        UPDATE exomem_tenant_lock_password_failures
        SET failures = GREATEST(failures - 1, 0),
            window_started_at = CASE WHEN failures - 1 <= 0 THEN NULL ELSE window_started_at END,
            updated_at = now()
        WHERE tenant_id = ${actor.tenantId}::uuid
      `;
      // Returned, not thrown: the right password's unit and its spent challenge still commit.
      const appRefusal = await lockAppRefusal(tx, account, input, actor);
      if (appRefusal) return { appRefusal };
      return { served: servedWrap(row) };
    }
    if (
      spent.failures >= budget &&
      spent.notice_queued_at === null &&
      spent.window_started_at !== null
    ) {
      const retryAt = new Date(spent.window_started_at.getTime() + 24 * 60 * 60 * 1000);
      const marked = await tx`
        /* exomem:tenant-lock-pause-password */
        UPDATE exomem_tenant_lock_password_failures
        SET paused_until = ${retryAt}, notice_queued_at = now(), updated_at = now()
        WHERE tenant_id = ${actor.tenantId}::uuid AND notice_queued_at IS NULL
        RETURNING tenant_id
      `;
      if (marked.rows.length === 1) {
        await queueTenantLockNotice(tx, account, {
          change: "password_paused",
          dedupeKey: `password_paused:${actor.tenantId}:${spent.window_started_at.toISOString()}`,
          retryAt,
        });
      }
    }
    return { refusedSignature: true as const };
  });
  if ("served" in outcome && outcome.served) return outcome.served;
  if ("appRefusal" in outcome && outcome.appRefusal) throw outcome.appRefusal;
  throw exomemErrors.factorRefused();
}

/** Serves a recovery or contact code wrap inside an owner session. */
export async function unlockCodeWrap(
  actor: FactorActor,
  input: { cellId: string; kind: "recovery" | "contact" } & LockAppCodes
) {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  const outcome = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    // Returned, not thrown: the app's counted try commits with the transaction.
    const appRefusal = await lockAppRefusal(tx, account, input, actor);
    if (appRefusal) return { appRefusal };
    const found = await tx`
      /* exomem:tenant-lock-serve-code-wrap */
      SELECT wrap.wrap_id, wrap.ciphertext, keys.key_check_value, keys.root_key_version
      FROM exomem_tenant_lock_wraps AS wrap
      JOIN exomem_tenant_lock_keys AS keys ON keys.cell_id = wrap.cell_id AND keys.tenant_id = wrap.tenant_id
      JOIN exomem_code_keys AS code_key ON code_key.id = wrap.code_key_id AND code_key.revoked_at IS NULL
      WHERE wrap.cell_id = ${input.cellId} AND wrap.tenant_id = ${actor.tenantId}::uuid
        AND wrap.method = ${input.kind === "recovery" ? "recovery_code" : "contact_code"}
    `;
    const row = found.rows[0] as WrapSecretRow | undefined;
    if (!row) throw exomemErrors.notFound();
    return { served: servedWrap(row) };
  });
  if ("appRefusal" in outcome) throw outcome.appRefusal;
  return outcome.served;
}

/** The owner-facing lock status: metadata only, never a wrap, salt, check key or key-check value. */
export async function lockStatus(actor: FactorActor) {
  requireLockActor(actor);
  return withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    const cellRows = await tx`
      /* exomem:tenant-lock-status-cell */
      SELECT exomem_cloud_active_cell_id(${actor.tenantId}::uuid) AS cell_id
    `;
    const cellId = cellRows.rows[0]?.cell_id as string | null;
    if (!cellId) throw exomemErrors.notFound();
    const keyRows = await tx`
      /* exomem:tenant-lock-status-key */
      SELECT ceremony_public_key IS NOT NULL AS registered, first_tenant_locked_statement_at,
             root_key_version, saved_code_confirmed_at
      FROM exomem_tenant_lock_keys WHERE cell_id = ${cellId} AND tenant_id = ${actor.tenantId}::uuid
    `;
    const key = keyRows.rows[0] as
      | {
          registered: boolean;
          first_tenant_locked_statement_at: Date | null;
          root_key_version: number | null;
          saved_code_confirmed_at: Date | null;
        }
      | undefined;
    const wraps = await tx`
      /* exomem:tenant-lock-status-wraps */
      SELECT wrap.wrap_id, wrap.method, wrap.credential_id, wrap.created_at,
             passkey.name AS passkey_name, passkey.revoked_at AS passkey_revoked_at
      FROM exomem_tenant_lock_wraps AS wrap
      LEFT JOIN exomem_passkeys AS passkey ON passkey.credential_id = wrap.credential_id
      WHERE wrap.cell_id = ${cellId} AND wrap.tenant_id = ${actor.tenantId}::uuid
      ORDER BY wrap.created_at, wrap.wrap_id
    `;
    const versions = await tx`
      /* exomem:tenant-lock-status-code-versions */
      SELECT GREATEST(
        COALESCE((SELECT max(version) FROM exomem_code_keys WHERE tenant_id = ${actor.tenantId}::uuid), 0),
        COALESCE((SELECT max(pending_code_key_version) FROM exomem_tenant_lock_wraps
          WHERE tenant_id = ${actor.tenantId}::uuid AND cell_id = ${cellId}), 0)
      )::int AS max_version
    `;
    const activeCodeKeys = await tx`
      /* exomem:tenant-lock-status-active-code-keys */
      SELECT kind, version, lower(encode(public_key, 'hex')) AS "publicKey"
      FROM exomem_code_keys
      WHERE tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL
        AND kind NOT IN (
          SELECT pending_code_key_kind FROM exomem_tenant_lock_wraps
          WHERE tenant_id = ${actor.tenantId}::uuid AND cell_id = ${cellId}
            AND pending_code_key_kind IS NOT NULL
        )
      UNION ALL
      SELECT pending_code_key_kind AS kind, pending_code_key_version AS version,
             lower(encode(pending_code_key_public_key, 'hex')) AS "publicKey"
      FROM exomem_tenant_lock_wraps
      WHERE tenant_id = ${actor.tenantId}::uuid AND cell_id = ${cellId}
        AND pending_code_key_kind IS NOT NULL
      ORDER BY version
    `;
    const wait = await readLiveTenantLockWait(tx, actor.tenantId, cellId);
    const failures = await tx`
      /* exomem:tenant-lock-status-password-failures */
      SELECT paused_until FROM exomem_tenant_lock_password_failures
      WHERE tenant_id = ${actor.tenantId}::uuid AND paused_until > now()
    `;
    return {
      cellId,
      tenantId: actor.tenantId,
      ceremonyKeyRegistered: key?.registered === true,
      enabled: key?.first_tenant_locked_statement_at != null,
      enabledAt: key?.first_tenant_locked_statement_at?.toISOString() ?? null,
      rootKeyVersion: key?.root_key_version ?? null,
      savedCodeConfirmed: key?.saved_code_confirmed_at != null,
      totpRequired: account.app?.confirmed === true,
      totpLocked: account.app?.confirmed === true && account.app.locked,
      nextCodeKeyVersion: Number(versions.rows[0]!.max_version) + 1,
      activeCodeKeys: activeCodeKeys.rows as {
        kind: "recovery" | "contact";
        version: number;
        publicKey: string;
      }[],
      passwordPausedUntil: (failures.rows[0]?.paused_until as Date | null)?.toISOString() ?? null,
      passwordFloorGuesses: tenantLockPasswordFloorGuesses(),
      // The browser signs the client-challenge ceremonies (export, delete, cancel) over this
      // session's id, which the challenge route already hands out for the set-up ones.
      sessionId: actor.sessionId,
      // The clock `verifyCeremonyProof` checks a proof's times against. A browser signs on this
      // clock, not its own, so a device that runs fast or slow still passes.
      serverNow: new Date().toISOString(),
      waitHours: waitHoursOrNull(),
      wait,
      wraps: (
        wraps.rows as {
          wrap_id: string;
          method: string;
          credential_id: Buffer | null;
          created_at: Date;
          passkey_name: string | null;
          passkey_revoked_at: Date | null;
        }[]
      ).map((row) => ({
        wrapId: row.wrap_id,
        method: row.method,
        ...(row.credential_id ? { credentialId: row.credential_id.toString("base64url") } : {}),
        ...(row.method === "prf_passkey"
          ? { passkeyName: row.passkey_name, passkeyRevoked: row.passkey_revoked_at !== null }
          : {}),
        createdAt: row.created_at.toISOString(),
      })),
    };
  });
}
