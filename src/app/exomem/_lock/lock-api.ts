/**
 * The browser's side of the tenant-lock routes. Every call is same-origin; mutations carry the
 * owner session's CSRF header through postPrivateJson. Secret bytes never appear in these types:
 * wraps, salts, public keys, signatures and the key-check value are base64url or hex text.
 */

import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type {
  CeremonyArguments,
  CeremonyOperation,
  CeremonyProof,
  CodeKeyInput,
} from "@/lib/exomem-hosted/ceremony-proof";
import type { LockAppCodes } from "@/lib/exomem-hosted/tenant-lock-totp";
import type {
  TenantLockWait,
  TenantLockWaitOperation,
} from "@/lib/exomem-hosted/tenant-lock-waits";
import {
  getPrivateJson,
  HostedBrowserError,
  postPrivateJson,
} from "@/lib/exomem-hosted/hosted-browser";
import { LOCK_REQUEST_MS, postLockChange } from "./lock-request";

export type { LockAppCodes, TenantLockWait, TenantLockWaitOperation };

/** The requests Home starts and uses: export and deletion. The re-key has no Home screen yet. */
export const HOME_WAIT_OPERATIONS = [
  "export",
  "delete",
] as const satisfies readonly TenantLockWaitOperation[];
export type HomeWaitOperation = (typeof HOME_WAIT_OPERATIONS)[number];

const ROOT = "/api/exomem/cloud/lock";

export type LockWrapView = {
  wrapId: string;
  method: "prf_passkey" | "password" | "recovery_code" | "contact_code";
  credentialId?: string;
  passkeyName?: string | null;
  passkeyRevoked?: boolean;
  createdAt: string;
};

export type LockStatus = {
  cellId: string;
  tenantId: string;
  ceremonyKeyRegistered: boolean;
  enabled: boolean;
  enabledAt: string | null;
  rootKeyVersion: number | null;
  savedCodeConfirmed: boolean;
  totpRequired: boolean;
  totpLocked: boolean;
  nextCodeKeyVersion: number;
  activeCodeKeys: CodeKeyInput[];
  passwordPausedUntil: string | null;
  passwordFloorGuesses: number;
  /** The owner session's id, which the client-challenge ceremony proofs sign over. */
  sessionId: string;
  /** The server's clock when it answered, which the client-challenge proofs are signed on. */
  serverNow: string;
  /** This browser's clock when the status arrived, which `readLockStatus` sets. */
  readAt: number;
  /** Hours a request without a secret waits; null when the setting is invalid. */
  waitHours: number | null;
  /** The live request without a secret; its state follows the clock (matured at `dueAt`). */
  wait: TenantLockWait | null;
  wraps: LockWrapView[];
};

export type PasskeyEnrolmentCandidate = {
  credentialId: string;
  verdict: "denied" | "untested" | "ok";
  reason?: string;
};

export type ServedLockWrap = {
  wrapId: string;
  wrap: string;
  keyCheckValue: string;
  rootKeyVersion: number;
};

export async function readLockStatus(): Promise<LockStatus> {
  const status = (await getPrivateJson(ROOT, AbortSignal.timeout(LOCK_REQUEST_MS))) as Omit<
    LockStatus,
    "readAt"
  >;
  return { ...status, readAt: Date.now() };
}

/** The lock in front of an export or a deletion: none, on, or not known right now. */
export type LockedCell =
  | { kind: "open" }
  | { kind: "locked"; status: LockStatus }
  | { kind: "unknown"; signedOut: boolean };

export async function readLockedCell(): Promise<LockedCell> {
  try {
    const status = await readLockStatus();
    return status.enabled ? { kind: "locked", status } : { kind: "open" };
  } catch (error) {
    // The routes answer 404 with the switch off and for a caller the lock does not cover.
    if (error instanceof HostedBrowserError && error.status === 404) return { kind: "open" };
    const signedOut =
      error instanceof HostedBrowserError &&
      (error.status === 401 || error.code === "EXOMEM_SESSION_INVALID");
    return { kind: "unknown", signedOut };
  }
}

export async function issueLockChallenge<O extends CeremonyOperation>(input: {
  cellId: string;
  operation: O;
  arguments: CeremonyArguments[O];
}): Promise<{ challenge: string; expiresAt: string; sessionId: string }> {
  return (await postPrivateJson(`${ROOT}/challenge`, {
    cellId: input.cellId,
    operation: input.operation,
    arguments: input.arguments,
  })) as { challenge: string; expiresAt: string; sessionId: string };
}

export async function registerLockCeremonyKey(input: {
  cellId: string;
  publicKey: string;
  keyCheckValue: string;
  rootKeyVersion: number;
  warningAcknowledged: true;
  proof: CeremonyProof;
  totpCode?: string | null;
}): Promise<void> {
  await postPrivateJson(`${ROOT}/ceremony-key`, input);
}

export async function enableTenantLock(
  input: {
    cellId: string;
    recipient: string;
    codeKeys: CodeKeyInput[];
    proof: CeremonyProof;
  } & LockAppCodes
): Promise<{ statement: string; generation: number; expiresAt: string }> {
  return (await postPrivateJson(`${ROOT}/enable`, input)) as {
    statement: string;
    generation: number;
    expiresAt: string;
  };
}

export async function enrolLockWrap(
  input: {
    cellId: string;
    arguments: CeremonyArguments["enrolLockWrap"];
    savedCodeConfirmed: boolean;
    response: AuthenticationResponseJSON | null;
    proof: CeremonyProof;
  } & LockAppCodes
): Promise<{ wrapId: string }> {
  const body = await postLockChange(`${ROOT}/wraps`, {
    cellId: input.cellId,
    ...input.arguments,
    savedCodeConfirmed: input.savedCodeConfirmed,
    response: input.response,
    proof: input.proof,
    totpCode: input.totpCode ?? null,
    nextTotpCode: input.nextTotpCode ?? null,
  });
  return { wrapId: body.wrapId as string };
}

export async function removeLockWrap(
  input: {
    cellId: string;
    wrapId: string;
    proof: CeremonyProof;
  } & LockAppCodes
): Promise<void> {
  await postLockChange(`${ROOT}/wraps/remove`, input);
}

export async function passkeyEnrolmentCandidates(input: {
  cellId: string;
}): Promise<PasskeyEnrolmentCandidate[]> {
  const body = await postPrivateJson(`${ROOT}/unlock/passkey/options`, {
    cellId: input.cellId,
    purpose: "candidates",
  });
  return body.candidates as PasskeyEnrolmentCandidate[];
}

export async function passkeyLockOptions(input: {
  cellId: string;
  purpose: "unlock" | "enrol";
  credentialId?: string | null;
}): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const body = await postPrivateJson(`${ROOT}/unlock/passkey/options`, input);
  return body.options as PublicKeyCredentialRequestOptionsJSON;
}

export async function unlockWithPasskeyAssertion(
  input: {
    cellId: string;
    response: AuthenticationResponseJSON;
  } & LockAppCodes
): Promise<ServedLockWrap> {
  return (await postPrivateJson(`${ROOT}/unlock/passkey`, input)) as ServedLockWrap;
}

export async function issuePasswordUnlockChallenge(input: { cellId: string }): Promise<{
  challenge: string;
  expiresAt: string;
  salt: string;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}> {
  return (await postPrivateJson(`${ROOT}/unlock/password/challenge`, input)) as {
    challenge: string;
    expiresAt: string;
    salt: string;
    memoryKiB: number;
    iterations: number;
    parallelism: number;
  };
}

export async function unlockWithPasswordCheck(
  input: {
    cellId: string;
    challenge: string;
    signature: string;
  } & LockAppCodes
): Promise<ServedLockWrap> {
  return (await postPrivateJson(`${ROOT}/unlock/password`, input)) as ServedLockWrap;
}

/** Starts a request without a secret; the server asks for its factors by error code. */
export async function startLockWait(input: {
  operation: TenantLockWaitOperation;
}): Promise<TenantLockWait> {
  const body = await postLockChange(`${ROOT}/wait`, input);
  return body.wait as TenantLockWait;
}

export async function cancelLockWait(input: {
  proof: CeremonyProof;
}): Promise<{ cancelled: boolean }> {
  const body = await postLockChange(`${ROOT}/wait/cancel`, input);
  return { cancelled: body.cancelled === true };
}

export async function unlockCodeWrap(
  input: {
    cellId: string;
    kind: "recovery" | "contact";
  } & LockAppCodes
): Promise<ServedLockWrap> {
  return (await postPrivateJson(`${ROOT}/unlock/code`, input)) as ServedLockWrap;
}
