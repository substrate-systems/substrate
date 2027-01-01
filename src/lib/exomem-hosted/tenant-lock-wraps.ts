/** Tenant-lock wrap enrolment and removal, dark behind `EXOMEM_TENANT_LOCK`. */

import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import type { CeremonyProof } from "./ceremony-proof";
import { applyAddCodeKey, applyReplaceCodeKeys, applyRevokeCodeKey } from "./code-keys";
import { withExomemTransaction, type ExomemSql } from "./db";
import { exomemErrors } from "./errors";
import { withPasskeyAssertion } from "./passkeys";
import { lockFactorAccount } from "./sign-in-factor-state";
import { signInFactorSettings } from "./sign-in-factor-settings";
import {
  consumeLockChallenge,
  normalizeLockArguments,
  ownedCell,
  acceptLockCeremony,
  proofValid,
  requireEnrolmentFinished,
  requireLockActor,
} from "./tenant-lock";
import { queueTenantLockNotice } from "./tenant-lock-notices";
import { tenantLockPasskeyPolicy } from "./tenant-lock-config";
import { passkeyEnrolmentVerdict } from "./tenant-lock-passkey-policy";
import { lockAppRefusal, type LockAppCodes } from "./tenant-lock-totp";
import { lockPasskeyBinding } from "./tenant-lock-unlock";
import type { FactorActor } from "./sign-in-factor-state";

type EnrolInput = LockAppCodes & {
  cellId: string;
  arguments: unknown;
  proof: CeremonyProof;
  response?: AuthenticationResponseJSON | null;
  savedCodeConfirmed?: boolean;
  browser?: string | null;
};

type LockKeyRow = {
  ceremony_public_key: Uint8Array | null;
  root_key_version: number | null;
  first_tenant_locked_statement_at: Date | null;
};

async function lockedCeremonyKey(
  tx: Parameters<Parameters<typeof withExomemTransaction>[0]>[0],
  cellId: string,
  tenantId: string
) {
  const { rows } = await tx`
    /* exomem:tenant-lock-wrap-ceremony-key */
    SELECT ceremony_public_key, root_key_version, first_tenant_locked_statement_at
    FROM exomem_tenant_lock_keys
    WHERE cell_id = ${cellId} AND tenant_id = ${tenantId}::uuid
    FOR UPDATE
  `;
  return (rows[0] as LockKeyRow | undefined) ?? null;
}

/**
 * Enrols or replaces one wrap under the cell ceremony key's proof. A passkey wrap also carries the
 * double-unlock ceremony's second assertion; a code wrap and its sign-in code key change atomically.
 */
export async function enrolLockWrap(
  actor: FactorActor,
  input: EnrolInput
): Promise<{ wrapId: string }> {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  const args = normalizeLockArguments("enrolLockWrap", input.arguments);
  const settings = signInFactorSettings();
  const outcome = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    await consumeLockChallenge(tx, actor, {
      cellId: input.cellId,
      operation: "enrolLockWrap",
      arguments: args,
      proof: input.proof,
    });
    const keyRow = await lockedCeremonyKey(tx, input.cellId, actor.tenantId);
    if (
      !(keyRow?.ceremony_public_key instanceof Uint8Array) ||
      keyRow.root_key_version === null ||
      !proofValid(Buffer.from(keyRow.ceremony_public_key), {
        cellId: input.cellId,
        operation: "enrolLockWrap",
        arguments: args,
        sessionId: actor.sessionId,
        proof: input.proof,
      })
    ) {
      return { refused: true as const };
    }
    // Returned, not thrown: the app's counted try commits with the transaction.
    const appRefusal = await lockAppRefusal(tx, account, input, actor);
    if (appRefusal) return { refused: true as const, appRefusal };
    await acceptLockCeremony(tx, account, input.cellId);

    const ciphertext = Buffer.from(args.wrap, "base64url");
    let credentialId: Buffer | null = null;
    let prfSalt: Buffer | null = null;
    let passwordSalt: Buffer | null = null;
    let checkPublicKey: Buffer | null = null;
    let codeKeyId: string | null = null;
    let pendingCodeKey: typeof args.codeKey | null = null;

    if (args.method === "prf_passkey") {
      if (!input.response) throw exomemErrors.invalidRequest();
      credentialId = Buffer.from(args.credentialId!, "base64url");
      prfSalt = Buffer.from(args.prfSalt!, "base64url");
      const assertedCredentialId = credentialId;
      await withPasskeyAssertion(
        {
          response: input.response,
          purpose: "lock_unlock",
          binding: lockPasskeyBinding(actor, input.cellId),
          tenantId: actor.tenantId,
          requireUserVerification: true,
          settings,
        },
        async (sameTx, passkey) => {
          if (!assertedCredentialId || !passkey.credential_id.equals(assertedCredentialId))
            throw exomemErrors.factorRefused();
          const credential = await sameTx`
            /* exomem:tenant-lock-enrol-passkey-policy */
            SELECT aaguid::text AS aaguid, attachment, transports FROM exomem_passkeys
            WHERE tenant_id = ${actor.tenantId}::uuid AND credential_id = ${assertedCredentialId}
              AND revoked_at IS NULL
          `;
          const credentialRow = credential.rows[0] as
            | { aaguid: string; attachment: string | null; transports: string[] }
            | undefined;
          if (!credentialRow) throw exomemErrors.passkeyUnknown();
          const verdict = passkeyEnrolmentVerdict(
            {
              aaguid: credentialRow.aaguid,
              attachment: credentialRow.attachment,
              transports: credentialRow.transports,
            },
            input.browser ?? null,
            tenantLockPasskeyPolicy()
          );
          if (verdict.verdict === "denied") throw exomemErrors.passkeyDenied(verdict.reason);
          const existing = await sameTx`
            /* exomem:tenant-lock-existing-passkey-wrap-salt */
            SELECT prf_salt FROM exomem_tenant_lock_wraps
            WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
              AND method = 'prf_passkey' AND credential_id = ${assertedCredentialId}
          `;
          const existingSalt = existing.rows[0]?.prf_salt as Buffer | undefined;
          if (existingSalt && existingSalt.equals(prfSalt!)) throw exomemErrors.invalidRequest();
          await sameTx`
            /* exomem:tenant-lock-delete-passkey-wrap */
            DELETE FROM exomem_tenant_lock_wraps
            WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
              AND method = 'prf_passkey' AND credential_id = ${assertedCredentialId}
          `;
        },
        { inTransaction: tx }
      );
    } else if (args.method === "password") {
      passwordSalt = Buffer.from(args.password!.salt, "base64url");
      checkPublicKey = Buffer.from(args.password!.checkPublicKey, "base64url");
      await tx`
        /* exomem:tenant-lock-delete-password-wrap */
        DELETE FROM exomem_tenant_lock_wraps
        WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid AND method = 'password'
      `;
    } else {
      if (args.method === "recovery_code" && input.savedCodeConfirmed !== true)
        throw exomemErrors.invalidRequest();
      if (keyRow.first_tenant_locked_statement_at === null) {
        pendingCodeKey = args.codeKey!;
      } else {
        const active = account.activeCodeKeys.some((key) => key.kind === args.codeKey!.kind);
        const ids = active
          ? await applyReplaceCodeKeys(tx, account, [args.codeKey!])
          : [await applyAddCodeKey(tx, account, args.codeKey!)];
        codeKeyId = ids[0]!;
      }
      await tx`
        /* exomem:tenant-lock-delete-code-wrap */
        DELETE FROM exomem_tenant_lock_wraps
        WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid AND method = ${args.method}
      `;
      if (args.method === "recovery_code") {
        await tx`
          /* exomem:tenant-lock-save-code-confirmed */
          UPDATE exomem_tenant_lock_keys SET saved_code_confirmed_at = now(), updated_at = now()
          WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
        `;
      }
    }

    const inserted = await tx`
      /* exomem:tenant-lock-insert-wrap */
      INSERT INTO exomem_tenant_lock_wraps (
        cell_id, tenant_id, method, credential_id, code_key_id,
        pending_code_key_kind, pending_code_key_version, pending_code_key_public_key,
        wrap_format_version, root_key_version, ciphertext,
        prf_salt, password_salt, argon2_memory_kib, argon2_iterations, argon2_parallelism, check_public_key
      ) VALUES (
        ${input.cellId}, ${actor.tenantId}::uuid, ${args.method}, ${credentialId}, ${codeKeyId}::uuid,
        ${pendingCodeKey?.kind ?? null}, ${pendingCodeKey?.version ?? null},
        ${pendingCodeKey ? Buffer.from(pendingCodeKey.publicKey, "hex") : null},
        1, ${keyRow.root_key_version}, ${ciphertext}, ${prfSalt}, ${passwordSalt},
        ${args.password?.memoryKiB ?? null}, ${args.password?.iterations ?? null},
        ${args.password?.parallelism ?? null}, ${checkPublicKey}
      )
      RETURNING wrap_id
    `;
    const wrapId = inserted.rows[0]!.wrap_id as string;
    if (keyRow.first_tenant_locked_statement_at !== null) {
      await queueTenantLockNotice(tx, account, {
        change: "wrap_added",
        dedupeKey: `wrap_added:${wrapId}`,
      });
    }
    return { refused: false as const, wrapId };
  });
  if (outcome.refused) throw outcome.appRefusal ?? exomemErrors.ceremonyProofRefused();
  return { wrapId: outcome.wrapId };
}

/**
 * Refuses a removal that would leave the cell without a working unlock method: a password wrap,
 * or a passkey wrap whose passkey is active. Removing anything else never refuses. The caller
 * holds the tenant row, so no other change to the cell's wraps or passkeys runs between this
 * count and its removal.
 */
export async function requireWorkingUnlockLeft(
  tx: ExomemSql,
  input: {
    cellId: string;
    tenantId: string;
    removing: { wrapId: string } | { credentialId: Buffer };
  }
): Promise<void> {
  const wrapId = "wrapId" in input.removing ? input.removing.wrapId : null;
  const credentialId = "credentialId" in input.removing ? input.removing.credentialId : null;
  // COALESCE: a comparison with the absent side is NULL, which FILTER would read as neither.
  const { rows } = await tx`
    /* exomem:tenant-lock-count-working-methods */
    SELECT
      count(*) FILTER (WHERE removing)::int AS removing,
      count(*) FILTER (WHERE NOT removing)::int AS kept
    FROM (
      SELECT COALESCE(
        item.wrap_id = ${wrapId}::uuid OR item.credential_id = ${credentialId}::bytea, false
      ) AS removing
      FROM exomem_tenant_lock_wraps AS item
      LEFT JOIN exomem_passkeys AS passkey ON passkey.credential_id = item.credential_id
      WHERE item.cell_id = ${input.cellId} AND item.tenant_id = ${input.tenantId}::uuid
        AND (item.method = 'password' OR (item.method = 'prf_passkey' AND passkey.revoked_at IS NULL))
    ) AS working
  `;
  const counts = rows[0] as { removing: number; kept: number };
  if (counts.removing > 0 && counts.kept === 0) throw exomemErrors.tenantLockLastUnlockMethod();
}

/** Removes one wrap under ceremony proof, enforcing the recovery and last-working-method rules. */
export async function removeLockWrap(
  actor: FactorActor,
  input: { cellId: string; wrapId: string; proof: CeremonyProof } & LockAppCodes
): Promise<void> {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  const args = normalizeLockArguments("removeLockWrap", { wrapId: input.wrapId });
  const outcome = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    await consumeLockChallenge(tx, actor, {
      cellId: input.cellId,
      operation: "removeLockWrap",
      arguments: args,
      proof: input.proof,
    });
    const keyRow = await lockedCeremonyKey(tx, input.cellId, actor.tenantId);
    if (
      !(keyRow?.ceremony_public_key instanceof Uint8Array) ||
      !proofValid(Buffer.from(keyRow.ceremony_public_key), {
        cellId: input.cellId,
        operation: "removeLockWrap",
        arguments: args,
        sessionId: actor.sessionId,
        proof: input.proof,
      })
    ) {
      return { refused: true as const };
    }
    // Returned, not thrown: the app's counted try commits with the transaction.
    const appRefusal = await lockAppRefusal(tx, account, input, actor);
    if (appRefusal) return { refused: true as const, appRefusal };
    await acceptLockCeremony(tx, account, input.cellId);
    const found = await tx`
      /* exomem:tenant-lock-remove-read-wrap */
      SELECT wrap.wrap_id, wrap.method, wrap.code_key_id
      FROM exomem_tenant_lock_wraps AS wrap
      WHERE wrap.cell_id = ${input.cellId} AND wrap.tenant_id = ${actor.tenantId}::uuid
        AND wrap.wrap_id = ${args.wrapId}::uuid
      FOR UPDATE OF wrap
    `;
    const wrap = found.rows[0] as
      | {
          wrap_id: string;
          method: string;
          code_key_id: string | null;
        }
      | undefined;
    if (!wrap) throw exomemErrors.notFound();
    if (wrap.method === "recovery_code") throw exomemErrors.tenantLockLastRecoveryWrap();
    await requireWorkingUnlockLeft(tx, {
      cellId: input.cellId,
      tenantId: actor.tenantId,
      removing: { wrapId: wrap.wrap_id },
    });
    await tx`
      /* exomem:tenant-lock-delete-wrap */
      DELETE FROM exomem_tenant_lock_wraps WHERE wrap_id = ${wrap.wrap_id}::uuid
    `;
    if (wrap.method === "contact_code" && wrap.code_key_id)
      await applyRevokeCodeKey(tx, account, wrap.code_key_id);
    if (keyRow.first_tenant_locked_statement_at !== null) {
      await queueTenantLockNotice(tx, account, {
        change: "wrap_removed",
        dedupeKey: `wrap_removed:${wrap.wrap_id}`,
      });
    }
    return { refused: false as const };
  });
  if (outcome.refused) throw outcome.appRefusal ?? exomemErrors.ceremonyProofRefused();
}
