/**
 * Passkeys (decisions 2-4): options, registration, sign-in on its own, the factor check, rename
 * and removal. `@simplewebauthn/server` builds the options and verifies each response against the
 * challenge that decision 4's module checked; this module owns storage, policy and the counter.
 */

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { cose, decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { randomBytes } from "node:crypto";
import type { CodeKeyInput } from "./ceremony-proof";
import { insertCodeKey } from "./code-keys";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { exomemErrors, ExomemHostedError } from "./errors";
import { emitAccessEvent } from "./http";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";
import {
  checkCeremonyChallenge,
  consumeChallengeDigest,
  mintCeremonyChallenge,
  type CeremonyPurpose,
} from "./sign-in-challenge";
import {
  afterFactorAdded,
  authorizeFactorChange,
  lockFactorAccount,
  MAX_ACTIVE_PASSKEYS,
  queueFactorNotice,
  recordFactorCheck,
  type FactorActor,
} from "./sign-in-factor-state";
import type { SignInFactorSettings } from "./sign-in-factor-settings";

const RP_NAME = "Evermatter";
const CEREMONY_TIMEOUT_MS = 5 * 60 * 1000;

/** The two ways Home adds a passkey (decision 3's hints). */
export type PasskeyAddKind = "passkey" | "security_key";

/** What Home and the keys side read about a passkey. */
export type PasskeyView = {
  id: string;
  credentialId: string;
  name: string;
  attachment: string | null;
  transports: string[];
  aaguid: string;
  backupEligible: boolean;
  backedUp: boolean;
  userVerified: boolean;
  prfEnabled: "yes" | "no" | "unknown";
  createdAt: string;
  lastUsedAt: string | null;
  status:
    | { state: "active" }
    // The `revoked_cause` column's closed set, as `exomem_passkeys_revoked_cause_check` declares it.
    | { state: "revoked"; at: string; cause: "owner" | "recovery" | "keys_side" | "reset" };
};

type PasskeyRow = {
  id: string;
  credential_id: Buffer;
  name: string;
  attachment: string | null;
  transports: string[];
  aaguid: string;
  backup_eligible: boolean;
  backup_state: boolean;
  user_verified: boolean;
  prf_enabled: "yes" | "no" | "unknown";
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  // The `revoked_cause` column's closed set, as `exomem_passkeys_revoked_cause_check` declares it.
  revoked_cause: "owner" | "recovery" | "keys_side" | "reset" | null;
};

export function passkeyView(row: PasskeyRow): PasskeyView {
  return {
    id: row.id,
    credentialId: row.credential_id.toString("base64url"),
    name: row.name,
    attachment: row.attachment,
    transports: row.transports,
    aaguid: row.aaguid,
    backupEligible: row.backup_eligible,
    backedUp: row.backup_state,
    userVerified: row.user_verified,
    prfEnabled: row.prf_enabled,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
    status: row.revoked_at
      ? { state: "revoked", at: row.revoked_at.toISOString(), cause: row.revoked_cause! }
      : { state: "active" },
  };
}

function requirePasskeys(settings: SignInFactorSettings): string {
  if (!settings.passkeysOffered || !settings.rpId) throw exomemErrors.passkeysUnavailable();
  return settings.rpId;
}

/** What a registration or factor-check challenge binds: the owner or recovery session. */
export function actorBinding(actor: FactorActor): string {
  return actor.kind === "owner" ? `owner:${actor.sessionId}` : `recovery:${actor.recoverySessionId}`;
}

/** The challenge a response carries, read from its `clientDataJSON`. */
function responseChallenge(clientDataJSON: unknown): string {
  try {
    const parsed = JSON.parse(Buffer.from(String(clientDataJSON), "base64url").toString("utf8")) as { challenge?: unknown };
    if (typeof parsed.challenge === "string") return parsed.challenge;
  } catch {
    // Falls through to the refusal.
  }
  throw exomemErrors.factorRefused();
}

/** `prf.enabled` from the client extension results: a browser that says nothing leaves it unknown. */
function prfEnabled(results: RegistrationResponseJSON["clientExtensionResults"]): "yes" | "no" | "unknown" {
  const enabled = (results?.prf as { enabled?: unknown } | undefined)?.enabled;
  return enabled === true ? "yes" : enabled === false ? "no" : "unknown";
}

async function activeCredentials(tx: ExomemSql, tenantId: string) {
  const { rows } = await tx`
    /* exomem:active-passkey-credentials */
    SELECT credential_id, transports FROM exomem_passkeys
    WHERE tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
    ORDER BY created_at
    LIMIT ${MAX_ACTIVE_PASSKEYS}
  `;
  return (rows as { credential_id: Buffer; transports: string[] }[]).map((row) => ({
    id: row.credential_id.toString("base64url"),
    transports: row.transports as AuthenticatorTransport[],
  }));
}

/**
 * Registration options for Home's "Add a passkey" or "Add a security key". Gives the account its
 * 32-byte WebAuthn user handle on first use, and excludes its active credentials.
 */
export async function passkeyRegistrationOptions(
  actor: FactorActor,
  kind: PasskeyAddKind,
  settings: SignInFactorSettings
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const rpID = requirePasskeys(settings);
  const { handle, email, credentials } = await withExomemTransaction(async (tx) => {
    const { rows } = await tx`
      /* exomem:passkey-user-handle */
      UPDATE exomem_tenants AS tenant
      SET webauthn_user_handle = COALESCE(tenant.webauthn_user_handle, ${randomBytes(32)})
      FROM exomem_users AS owner
      WHERE tenant.id = ${actor.tenantId}::uuid AND owner.id = tenant.owner_user_id
        AND NOT tenant.marketplace_reviewer_purpose
      RETURNING tenant.webauthn_user_handle, owner.email::text AS email
    `;
    const row = rows[0] as { webauthn_user_handle: Buffer; email: string } | undefined;
    if (!row) throw exomemErrors.entitlementDenied();
    return { handle: row.webauthn_user_handle, email: row.email, credentials: await activeCredentials(tx, actor.tenantId) };
  });
  const { challenge } = mintCeremonyChallenge("registration", actorBinding(actor));
  const securityKey = kind === "security_key";
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: email,
    userDisplayName: email,
    userID: Uint8Array.from(handle),
    challenge: Uint8Array.from(Buffer.from(challenge, "base64url")),
    timeout: CEREMONY_TIMEOUT_MS,
    attestationType: "none",
    excludeCredentials: credentials,
    // A fresh object each call: the library writes the attachment into the object it is given.
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "preferred",
      ...(securityKey ? { authenticatorAttachment: "cross-platform" as const } : {}),
    },
    // Asks only whether the credential supports PRF; no evaluation input, so no output exists.
    extensions: { prf: {} } as Record<string, unknown>,
  });
  return { ...options, hints: securityKey ? ["security-key"] : ["client-device", "hybrid"] };
}

/**
 * Authentication options. A sign-in binds nothing and names no credential, so it reads no account
 * and works with autofill; the second step and a factor check name the account's credentials.
 */
export async function passkeyAuthenticationOptions(
  input:
    | { purpose: "sign_in" }
    | { purpose: "second_step"; pendingId: string; tenantId: string }
    | { purpose: "factor_check"; actor: FactorActor }
    /** The cancel page's check (add-sign-in-reset decision 4): a raw binding, no session actor. */
    | { purpose: "factor_check"; binding: string; tenantId: string },
  settings: SignInFactorSettings
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const rpID = requirePasskeys(settings);
  const binding =
    input.purpose === "sign_in"
      ? null
      : input.purpose === "second_step"
        ? `pending:${input.pendingId}`
        : "actor" in input
          ? actorBinding(input.actor)
          : input.binding;
  const tenantId =
    input.purpose === "sign_in"
      ? null
      : input.purpose === "second_step"
        ? input.tenantId
        : "actor" in input
          ? input.actor.tenantId
          : input.tenantId;
  const allowCredentials = tenantId ? await withExomemTransaction((tx) => activeCredentials(tx, tenantId)) : [];
  if (tenantId && allowCredentials.length === 0) throw exomemErrors.notFound();
  const { challenge } = mintCeremonyChallenge(input.purpose, binding);
  return generateAuthenticationOptions({
    rpID,
    challenge: Uint8Array.from(Buffer.from(challenge, "base64url")),
    timeout: CEREMONY_TIMEOUT_MS,
    allowCredentials,
    // Alone, a passkey must verify the user; in the second step and a check it is preferred.
    userVerification: input.purpose === "sign_in" ? "required" : "preferred",
  });
}

export type PasskeyRegistrationInput = {
  response: RegistrationResponseJSON;
  name: string | null;
  kind: PasskeyAddKind;
  /** The recovery code key minted with the first factor, when the account holds none. */
  recoveryCodeKey: CodeKeyInput | null;
};

function passkeyName(name: string | null, kind: PasskeyAddKind): string {
  const trimmed = name?.trim() ?? "";
  if (trimmed.length > 64) throw exomemErrors.invalidRequest();
  return trimmed || (kind === "security_key" ? "Security key" : "Passkey");
}

/**
 * Verifies a registration and stores the passkey in one transaction: the account's lock, the
 * change's proof (decisions 7, 8 and 12), the used challenge, the limit of ten, the first
 * factor's recovery code key, the session's factor check, and the notice. A recovery session's
 * registration ends pending enrolment and returns the new owner session.
 */
export async function registerPasskey(
  actor: FactorActor,
  input: PasskeyRegistrationInput,
  settings: SignInFactorSettings
): Promise<{ passkeyId: string; ownerSession: (SessionMaterial & { sessionId: string }) | null }> {
  const rpID = requirePasskeys(settings);
  const name = passkeyName(input.name, input.kind);
  const challenge = responseChallenge(input.response?.response?.clientDataJSON);
  const checked = checkCeremonyChallenge(challenge, "registration", actorBinding(actor));
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge,
      expectedOrigin: settings.expectedOrigins,
      expectedRPID: rpID,
      // Decision 3: a key without user verification can be added; it works after the emailed code.
      requireUserVerification: false,
    });
  } catch {
    throw exomemErrors.factorRefused();
  }
  if (!verified.verified || !verified.registrationInfo) throw exomemErrors.factorRefused();
  const info = verified.registrationInfo;
  const material = actor.kind === "recovery" ? mintSessionMaterial() : undefined;
  const outcome = await withExomemTransaction(async (tx) => {
    const { account, session } = await lockFactorAccount(tx, actor);
    await authorizeFactorChange(tx, { actor, account, session, change: "add_factor", factorsOn: settings.factorsOn });
    if (account.activePasskeys >= MAX_ACTIVE_PASSKEYS) throw exomemErrors.factorLimitReached();
    await consumeChallengeDigest(tx, checked.digest, checked.expiresAt);
    const needsRecoveryCode = !account.hasFactor && !account.activeCodeKeys.some((key) => key.kind === "recovery");
    if (needsRecoveryCode) {
      if (!input.recoveryCodeKey || input.recoveryCodeKey.kind !== "recovery") throw exomemErrors.recoveryCodeRequired();
      await insertCodeKey(tx, account.tenantId, input.recoveryCodeKey);
    }
    const inserted = await tx`
      /* exomem:insert-passkey */
      INSERT INTO exomem_passkeys (
        tenant_id, credential_id, public_key, algorithm, sign_count, transports, aaguid, attachment,
        backup_eligible, backup_state, user_verified, prf_enabled, name
      ) VALUES (
        ${account.tenantId}::uuid, ${Buffer.from(info.credential.id, "base64url")}, ${Buffer.from(info.credential.publicKey)},
        ${coseAlgorithm(info.credential.publicKey)}, ${info.credential.counter}, ${info.credential.transports ?? []}::text[],
        ${info.aaguid}::uuid, ${input.response.authenticatorAttachment ?? null},
        ${info.credentialDeviceType === "multiDevice"}, ${info.credentialBackedUp}, ${info.userVerified},
        ${prfEnabled(input.response.clientExtensionResults)}, ${name}
      )
      ON CONFLICT (credential_id) DO NOTHING
      RETURNING id
    `;
    // A credential ID is unique across accounts and kept after revocation.
    if (inserted.rows.length !== 1) throw exomemErrors.factorRefused();
    const passkeyId = inserted.rows[0]!.id as string;
    const finished = await afterFactorAdded(tx, { actor, account, session, method: "passkey", ownerSession: material });
    await queueFactorNotice(tx, account, {
      change: "passkey_added",
      factorName: name,
      firstFactor: !account.hasFactor && !account.pendingEnrolment,
      dedupeKey: `passkey_added:${passkeyId}`,
    });
    return { passkeyId, ownerSessionId: finished?.ownerSessionId ?? null, tenantId: account.tenantId };
  });
  emitAccessEvent({ event: "access.factor.added", outcome: "succeeded", tenantId: outcome.tenantId, reason: "passkey" });
  return {
    passkeyId: outcome.passkeyId,
    ownerSession: material && outcome.ownerSessionId ? { ...material, sessionId: outcome.ownerSessionId } : null,
  };
}

/** The COSE algorithm of a credential public key (RFC 9053), read by the library's decoder. */
function coseAlgorithm(publicKey: Uint8Array): number {
  const alg = decodeCredentialPublicKey(Uint8Array.from(publicKey)).get(cose.COSEKEYS.alg);
  if (typeof alg !== "number") throw exomemErrors.factorRefused();
  return alg;
}

type StoredPasskey = {
  id: string;
  tenant_id: string;
  owner_user_id: string;
  credential_id: Buffer;
  public_key: Buffer;
  sign_count: string | number;
  transports: string[];
  name: string;
  counter_refusal_notified_at: Date | null;
  webauthn_user_handle: Buffer | null;
  email: string;
  time_zone: string | null;
  email_scheme: ExomemEmailScheme | null;
  theme_choice: ExomemThemeChoice | null;
};

/** Thrown out of a verify on a backwards counter; the refusal records itself once it commits. */
class CounterRefused extends Error {
  constructor(readonly passkey: StoredPasskey) {
    super("passkey counter went backwards");
  }
}

/**
 * Finds the credential and locks its tenant row with `FOR UPDATE OF` in one statement (decision 15),
 * verifies the assertion against the stored key, and applies decision 3's counter rule. The library
 * gets a zero counter, so a backwards counter reaches this rule, which records it and emails once.
 */
async function verifyStoredAssertion(
  tx: ExomemSql,
  input: {
    response: AuthenticationResponseJSON;
    challenge: string;
    tenantId: string | null;
    requireUserVerification: boolean;
    rpID: string;
    expectedOrigins: string[];
  }
): Promise<{ passkey: StoredPasskey; userVerified: boolean } | { counterRefused: true; passkey: StoredPasskey }> {
  let credentialId: Buffer;
  try {
    credentialId = Buffer.from(String(input.response.id), "base64url");
  } catch {
    throw exomemErrors.factorRefused();
  }
  const { rows } = await tx`
    /* exomem:find-passkey-lock-tenant */
    SELECT passkey.id, passkey.tenant_id, passkey.credential_id, passkey.public_key, passkey.sign_count,
           passkey.transports, passkey.name, passkey.counter_refusal_notified_at, tenant.webauthn_user_handle,
           tenant.owner_user_id, owner.email::text AS email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice
    FROM exomem_passkeys AS passkey
    JOIN exomem_tenants AS tenant
      ON tenant.id = passkey.tenant_id AND tenant.status IN ('provisioning', 'active', 'suspended')
     AND tenant.deleted_at IS NULL
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE passkey.credential_id = ${credentialId} AND passkey.revoked_at IS NULL
      AND (${input.tenantId}::uuid IS NULL OR passkey.tenant_id = ${input.tenantId}::uuid)
    -- The factor row locks and revocation rechecks inside this transaction: a sign-in reset's
    -- finish revoking this passkey under the tenant lock can never create a session after it.
    FOR UPDATE OF tenant, passkey
  `;
  const passkey = rows[0] as StoredPasskey | undefined;
  // Its own code, so the page can signal the provider; it says only that this credential does not
  // sign in here, which the provider's own list already shows the person holding it.
  if (!passkey) throw exomemErrors.passkeyUnknown();
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: input.challenge,
      expectedOrigin: input.expectedOrigins,
      expectedRPID: input.rpID,
      credential: {
        id: passkey.credential_id.toString("base64url"),
        publicKey: Uint8Array.from(passkey.public_key),
        counter: 0,
        transports: passkey.transports as AuthenticatorTransport[],
      },
      requireUserVerification: input.requireUserVerification,
    });
  } catch {
    throw exomemErrors.factorRefused();
  }
  if (!verified.verified) throw exomemErrors.factorRefused();
  // A response that names a user handle must name this account's: another account's credential
  // could verify here only if the handle check were skipped.
  const userHandle = input.response.response?.userHandle;
  if (
    passkey.webauthn_user_handle &&
    typeof userHandle === "string" &&
    Buffer.from(passkey.webauthn_user_handle).toString("base64url") !== userHandle
  ) {
    throw exomemErrors.factorRefused();
  }
  const stored = Number(passkey.sign_count);
  const next = verified.authenticationInfo.newCounter;
  if ((stored > 0 || next > 0) && next <= stored) {
    return { counterRefused: true, passkey };
  }
  await tx`
    /* exomem:passkey-used */
    UPDATE exomem_passkeys
    SET sign_count = ${next}, last_used_at = now(), backup_state = ${verified.authenticationInfo.credentialBackedUp}
    WHERE id = ${passkey.id}::uuid
  `;
  return { passkey, userVerified: verified.authenticationInfo.userVerified };
}

/**
 * Sets the refusal marker and queues the owner's notice of a backwards counter, in their own
 * committed transaction — the refusing transaction rolls back, and a caller's transaction (the
 * second step's completing one) would take them down with it. The guarded update and the dedupe
 * key keep the notice to the first refusal that commits.
 */
export async function commitCounterRefusal(error: unknown): Promise<boolean> {
  if (!(error instanceof CounterRefused)) return false;
  const passkey = error.passkey;
  await withExomemTransaction(async (tx) => {
    const { rows } = await tx`
      /* exomem:passkey-counter-refusal-notified */
      UPDATE exomem_passkeys SET counter_refusal_notified_at = now()
      WHERE id = ${passkey.id}::uuid AND counter_refusal_notified_at IS NULL
      RETURNING id
    `;
    if (rows.length !== 1) return;
    await queueFactorNotice(
      tx,
      { tenantId: passkey.tenant_id, email: passkey.email, timeZone: passkey.time_zone, emailScheme: passkey.email_scheme, themeChoice: passkey.theme_choice },
      { change: "counter_refused", factorName: passkey.name, dedupeKey: `counter_refused:${passkey.id}` }
    );
  });
  emitAccessEvent({ event: "access.passkey.counter_refused", outcome: "denied", tenantId: passkey.tenant_id });
  return true;
}

/**
 * Runs one assertion in its transaction. The challenge is consumed in a committed statement
 * before it: a challenge buys exactly one verification, so a refused assertion — whose
 * transaction rolls back — can never be retried on the same challenge. A backwards counter
 * refuses after recording itself through `commitCounterRefusal`.
 */
export async function withPasskeyAssertion<T>(
  input: {
    response: AuthenticationResponseJSON;
    purpose: CeremonyPurpose;
    binding: string | null;
    tenantId: string | null;
    requireUserVerification: boolean;
    settings: SignInFactorSettings;
  },
  then: (tx: ExomemSql, passkey: StoredPasskey) => Promise<T>,
  options: { inTransaction?: ExomemSql } = {}
): Promise<T> {
  const rpID = requirePasskeys(input.settings);
  const challenge = responseChallenge(input.response?.response?.clientDataJSON);
  const checked = checkCeremonyChallenge(challenge, input.purpose, input.binding);
  await consumeChallengeDigest(executeExomemSql, checked.digest, checked.expiresAt);
  const run = async (tx: ExomemSql) => {
    const result = await verifyStoredAssertion(tx, {
      response: input.response,
      challenge,
      tenantId: input.tenantId,
      requireUserVerification: input.requireUserVerification,
      rpID,
      expectedOrigins: input.settings.expectedOrigins,
    });
    if ("counterRefused" in result) throw new CounterRefused(result.passkey);
    return then(tx, result.passkey);
  };
  try {
    // Inside a caller's transaction the refusal must propagate first — the marker and notice can
    // only commit after that transaction rolls back, through `commitCounterRefusal`.
    if (options.inTransaction) return await run(options.inTransaction);
    return await withExomemTransaction(async (tx) => {
      try {
        return { value: await run(tx) };
      } catch (error) {
        if (error instanceof CounterRefused) return { refused: error };
        throw error;
      }
    }).then(async (result) => {
      if ("refused" in result) {
        // The verify's transaction committed before the refusal was known: record it, then refuse.
        await commitCounterRefusal(result.refused);
        throw result.refused;
      }
      return result.value;
    });
  } catch (error) {
    if (error instanceof CounterRefused) {
      // Its marker and notice were committed above, or the caller commits them after its own
      // transaction rolls back; either way the refusal answers as a refused factor.
      if (options.inTransaction) throw error;
      throw exomemErrors.factorRefused();
    }
    if (!(error instanceof ExomemHostedError) || error.code === "FACTOR_REFUSED" || error.code === "PASSKEY_UNKNOWN") {
      emitAccessEvent({ event: "access.passkey.refused", outcome: "denied", errorCode: error instanceof ExomemHostedError ? error.code : "INTERNAL_ERROR" });
    }
    throw error;
  }
}

/**
 * A passkey signs in on its own (decision 2): user verification required, and an owner session
 * whose methods name the passkey, inserted under the tenant lock that the credential lookup took.
 */
export async function signInWithPasskey(
  response: AuthenticationResponseJSON,
  settings: SignInFactorSettings
): Promise<SessionMaterial & { sessionId: string; tenantId: string; userId: string }> {
  const material = mintSessionMaterial();
  const row = await withPasskeyAssertion(
    { response, purpose: "sign_in", binding: null, tenantId: null, requireUserVerification: true, settings },
    async (tx, passkey) => {
      const inserted = await tx`
        /* exomem:passkey-sign-in-session */
        INSERT INTO exomem_sessions (
          user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods, factor_checked_at
        ) VALUES (
          ${passkey.owner_user_id}::uuid, ${passkey.tenant_id}::uuid, ${material.sessionDigest}, ${material.csrfDigest},
          ${material.expiresAt.toISOString()}, now(), ARRAY['passkey']::text[], now()
        )
        RETURNING id, tenant_id, user_id
      `;
      return inserted.rows[0] as { id: string; tenant_id: string; user_id: string };
    }
  );
  emitAccessEvent({ event: "access.passkey.signed_in", outcome: "succeeded", tenantId: row.tenant_id });
  return { ...material, sessionId: row.id, tenantId: row.tenant_id, userId: row.user_id };
}

/** A passkey check in an owner session: records the check time for the next 15 minutes. */
export async function checkPasskeyInSession(
  actor: FactorActor,
  response: AuthenticationResponseJSON,
  settings: SignInFactorSettings
): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  await withPasskeyAssertion(
    { response, purpose: "factor_check", binding: actorBinding(actor), tenantId: actor.tenantId, requireUserVerification: false, settings },
    (tx) => recordFactorCheck(tx, actor.sessionId, "passkey")
  );
}

/** The account's active passkeys, ten at most (decision 3), for Home's security card. */
export async function listActivePasskeys(execute: ExomemSql, tenantId: string): Promise<PasskeyView[]> {
  const { rows } = await execute`
    /* exomem:list-active-passkeys */
    SELECT id, credential_id, name, attachment, transports, aaguid::text AS aaguid, backup_eligible, backup_state,
           user_verified, prf_enabled, created_at, last_used_at, revoked_at, revoked_cause
    FROM exomem_passkeys
    WHERE tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
    ORDER BY created_at
  `;
  return (rows as PasskeyRow[]).map(passkeyView);
}

/** Renames an active passkey of the owner's account; the name is the owner's own label. */
export async function renamePasskey(actor: FactorActor, passkeyId: string, name: string): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 64) throw exomemErrors.invalidRequest();
  await withExomemTransaction(async (tx) => {
    await lockFactorAccount(tx, actor);
    const { rows } = await tx`
      /* exomem:rename-passkey */
      UPDATE exomem_passkeys SET name = ${trimmed}
      WHERE id = ${passkeyId}::uuid AND tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL
      RETURNING id
    `;
    if (rows.length !== 1) throw exomemErrors.notFound();
  });
}

/** Revokes one passkey and keeps its row, so the keys side can read its status. */
export async function revokePasskeyRow(
  tx: ExomemSql,
  input: { tenantId: string; where: { id: string } | { credentialId: Buffer }; cause: "owner" | "keys_side" }
): Promise<{ id: string; name: string }> {
  const id = "id" in input.where ? input.where.id : null;
  const credentialId = "credentialId" in input.where ? input.where.credentialId : null;
  const { rows } = await tx`
    /* exomem:revoke-passkey */
    UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = ${input.cause}
    WHERE tenant_id = ${input.tenantId}::uuid AND revoked_at IS NULL
      AND (id = ${id}::uuid OR credential_id = ${credentialId})
    RETURNING id, name
  `;
  if (rows.length !== 1) throw exomemErrors.notFound();
  return rows[0] as { id: string; name: string };
}

export async function removePasskey(actor: FactorActor, passkeyId: string, settings: SignInFactorSettings): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  const tenantId = await withExomemTransaction(async (tx) => {
    const { account, session } = await lockFactorAccount(tx, actor);
    await authorizeFactorChange(tx, { actor, account, session, change: "remove_factor", factorsOn: settings.factorsOn });
    const removed = await revokePasskeyRow(tx, { tenantId: account.tenantId, where: { id: passkeyId }, cause: "owner" });
    await queueFactorNotice(tx, account, { change: "passkey_removed", factorName: removed.name, dedupeKey: `passkey_removed:${removed.id}` });
    return account.tenantId;
  });
  emitAccessEvent({ event: "access.factor.removed", outcome: "succeeded", tenantId, reason: "passkey" });
}
