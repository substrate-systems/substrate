/**
 * Recovery and contact code keys (decision 6). Sign-in stores only each code's public key and
 * version; the client derives both (`code-key-derivation.ts`), so no code reaches the server.
 * Home's own routes change keys here under decision 8's or 12's proof. While the keys side's
 * tenant lock is on, only its ceremony changes them, through `sign-in-factors.ts`.
 */

import { codeChallengeMessage } from "./code-key-derivation";
import {
  CODE_KEY_KINDS,
  type CodeKeyInput,
  type CodeKeyKind,
  type KeysSideRecords,
} from "./ceremony-proof";
import { withExomemTransaction, type ExomemSql } from "./db";
import { verifyEd25519 } from "./ed25519-verify";
import { exomemErrors } from "./errors";
import {
  authorizeFactorChange,
  lockFactorAccount,
  queueFactorNotice,
  type FactorAccount,
  type FactorActor,
} from "./sign-in-factor-state";

const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/;
const MAX_VERSION = 0xffffffff;

/** Reads a code key from a request body, or throws: kind, version and public key in lowercase hex. */
export function readCodeKeyInput(value: unknown): CodeKeyInput {
  const entry = value as Partial<CodeKeyInput> | null;
  if (
    !entry ||
    typeof entry !== "object" ||
    !(CODE_KEY_KINDS as readonly unknown[]).includes(entry.kind) ||
    !Number.isInteger(entry.version) ||
    (entry.version as number) < 1 ||
    (entry.version as number) > MAX_VERSION ||
    typeof entry.publicKey !== "string" ||
    !PUBLIC_KEY_HEX.test(entry.publicKey)
  ) {
    throw exomemErrors.invalidRequest();
  }
  return {
    kind: entry.kind as CodeKeyKind,
    version: entry.version as number,
    publicKey: entry.publicKey,
  };
}

/** Inserts one code key; a taken version or a second active key of its kind refuses. */
export async function insertCodeKey(
  tx: ExomemSql,
  tenantId: string,
  key: CodeKeyInput
): Promise<string> {
  const { rows } = await tx`
    /* exomem:insert-code-key */
    INSERT INTO exomem_code_keys (tenant_id, kind, version, public_key)
    VALUES (${tenantId}::uuid, ${key.kind}, ${key.version}, ${Buffer.from(key.publicKey, "hex")})
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  if (rows.length !== 1) throw exomemErrors.codeKeyChangeRefused();
  return rows[0]!.id as string;
}

/** Revokes the active keys of the given kinds, or every active key when `kinds` is null. Returns their IDs. */
export async function revokeActiveCodeKeys(
  tx: ExomemSql,
  tenantId: string,
  kinds: CodeKeyKind[] | null
): Promise<string[]> {
  const { rows } = await tx`
    /* exomem:revoke-active-code-keys */
    UPDATE exomem_code_keys SET revoked_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
      AND (${kinds}::text[] IS NULL OR kind = ANY (${kinds}::text[]))
    RETURNING id
  `;
  return (rows as { id: string }[]).map((row) => row.id);
}

export async function applyAddCodeKey(
  tx: ExomemSql,
  account: FactorAccount,
  key: CodeKeyInput
): Promise<string> {
  if (account.activeCodeKeys.some((active) => active.kind === key.kind))
    throw exomemErrors.codeKeyChangeRefused();
  const id = await insertCodeKey(tx, account.tenantId, key);
  await queueFactorNotice(tx, account, {
    change: "code_key_added",
    dedupeKey: `code_key_added:${id}`,
  });
  return id;
}

/** Refuses the recovery code key while a factor exists: it can be replaced, not revoked. */
export async function applyRevokeCodeKey(
  tx: ExomemSql,
  account: FactorAccount,
  codeKeyId: string
): Promise<void> {
  const active = account.activeCodeKeys.find((key) => key.id === codeKeyId.toLowerCase());
  if (!active) throw exomemErrors.notFound();
  if (active.kind === "recovery" && account.hasFactor) throw exomemErrors.codeKeyChangeRefused();
  await tx`
    /* exomem:revoke-code-key */
    UPDATE exomem_code_keys SET revoked_at = now()
    WHERE id = ${active.id}::uuid AND tenant_id = ${account.tenantId}::uuid AND revoked_at IS NULL
  `;
  await queueFactorNotice(tx, account, {
    change: "code_key_revoked",
    dedupeKey: `code_key_revoked:${active.id}`,
  });
}

/** Replaces the active key of each kind given, revoking the old one in the same transaction. */
export async function applyReplaceCodeKeys(
  tx: ExomemSql,
  account: FactorAccount,
  keys: readonly CodeKeyInput[],
  options: { revokeKinds?: "given" | "all" } = {}
): Promise<string[]> {
  const kinds = keys.map((key) => key.kind);
  if (keys.length === 0 || new Set(kinds).size !== kinds.length)
    throw exomemErrors.invalidRequest();
  await revokeActiveCodeKeys(tx, account.tenantId, options.revokeKinds === "all" ? null : kinds);
  const ids: string[] = [];
  for (const key of keys) ids.push(await insertCodeKey(tx, account.tenantId, key));
  await queueFactorNotice(tx, account, {
    change: "code_key_replaced",
    dedupeKey: `code_key_replaced:${ids.join(",")}`,
  });
  return ids;
}

type HomeCodeKeyChange =
  | { op: "add"; key: CodeKeyInput }
  | { op: "revoke"; codeKeyId: string }
  | { op: "replace"; keys: CodeKeyInput[] };

/**
 * Home's code-key routes (task 5.4): refused while the tenant lock is on, which only the keys
 * side's ceremony may change; otherwise under decision 8's mailbox proof on an account without a
 * factor and decision 12's factor check on an account with one.
 */
export async function changeCodeKeysFromHome(
  actor: FactorActor,
  change: HomeCodeKeyChange,
  options: { factorsOn: boolean; records: KeysSideRecords }
): Promise<{ codeKeyIds: string[] }> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  return withExomemTransaction(async (tx) => {
    const { account, session } = await lockFactorAccount(tx, actor);
    if (await options.records.lockOn(tx, account.tenantId))
      throw exomemErrors.codeKeyChangeRefused();
    await authorizeFactorChange(tx, {
      actor,
      account,
      session,
      change: "code_key",
      factorsOn: options.factorsOn,
    });
    if (change.op === "add")
      return { codeKeyIds: [await applyAddCodeKey(tx, account, change.key)] };
    if (change.op === "revoke") {
      await applyRevokeCodeKey(tx, account, change.codeKeyId);
      return { codeKeyIds: [] };
    }
    return { codeKeyIds: await applyReplaceCodeKeys(tx, account, change.keys) };
  });
}

export type CodeKeySignature = { codeKeyId: string; signature: Buffer };

/**
 * The code-key versions the reset's cancel page signs for: the same fixed set for every
 * address, so the challenge's key list never tells an account's real keys or their versions
 * apart (add-sign-in-reset decision 4). Versions are never reused, and the window is fixed
 * because the cancel request's body cap and the browser's signing time grow with the list:
 * 128 is the largest list whose signatures still fit the route's 16 KiB body cap. A key
 * numbering above it cannot sign the challenge — that owner cancels on Home, by signing in
 * with a passkey, or with the app — and one holding only such a key without a mailbox has no
 * cancel path (add-sign-in-reset's Risks names it). The app proof has no version at all.
 */
export const CANCEL_CODE_KEY_VERSIONS = Array.from({ length: 128 }, (_, index) => index + 1);

/** A signature on the reset cancel page: the version the typed code derived under, and the signature. */
export type CancelCodeKeySignature = { version: number; signature: Buffer };

/**
 * Checks the cancel page's signatures over a 32-byte challenge: the page never learns a key's
 * id, so each signature names the version it derived under and is tried against the account's
 * active key of that version. Returns the first key that verifies, or null.
 */
export async function verifyCancelCodeSignatures(
  tx: ExomemSql,
  input: { tenantId: string; challenge: Buffer; signatures: readonly CancelCodeKeySignature[] }
): Promise<{ id: string; kind: CodeKeyKind; version: number } | null> {
  if (input.challenge.length !== 32 || input.signatures.length === 0) return null;
  const versions = [...new Set(input.signatures.map((entry) => entry.version))];
  const { rows } = await tx`
    /* exomem:find-active-code-keys-by-version */
    SELECT id, kind, version, public_key FROM exomem_code_keys
    WHERE tenant_id = ${input.tenantId}::uuid AND version = ANY(${versions}::int[]) AND revoked_at IS NULL
  `;
  const keys = rows as { id: string; kind: CodeKeyKind; version: number; public_key: Buffer }[];
  for (const key of keys) {
    const message = codeChallengeMessage(input.tenantId, key.version, input.challenge);
    for (const entry of input.signatures) {
      if (entry.version !== key.version) continue;
      if (verifyEd25519(key.public_key, message, entry.signature))
        return { id: key.id, kind: key.kind, version: key.version };
    }
  }
  return null;
}

/**
 * Checks a code's signatures over a 32-byte challenge, each with the named active code key of the
 * account (decision 6 step 5), in Node's `crypto`. The page cannot tell which key a typed code
 * belongs to, so it signs with the key it derives for each active version. Returns the first key
 * that verifies, or null. One query for every key.
 */
export async function verifyCodeKeySignatures(
  tx: ExomemSql,
  input: { tenantId: string; challenge: Buffer; signatures: readonly CodeKeySignature[] }
): Promise<{ id: string; kind: CodeKeyKind; version: number } | null> {
  if (input.challenge.length !== 32 || input.signatures.length === 0) return null;
  const { rows } = await tx`
    /* exomem:find-active-code-keys */
    SELECT id, kind, version, public_key FROM exomem_code_keys
    WHERE id = ANY(${input.signatures.map((entry) => entry.codeKeyId)}::uuid[])
      AND tenant_id = ${input.tenantId}::uuid AND revoked_at IS NULL
  `;
  const keys = rows as { id: string; kind: CodeKeyKind; version: number; public_key: Buffer }[];
  for (const entry of input.signatures) {
    const key = keys.find((candidate) => candidate.id === entry.codeKeyId);
    if (!key) continue;
    const message = codeChallengeMessage(input.tenantId, key.version, input.challenge);
    if (verifyEd25519(key.public_key, message, entry.signature))
      return { id: key.id, kind: key.kind, version: key.version };
  }
  return null;
}
