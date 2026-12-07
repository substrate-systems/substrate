/**
 * The browser's side of the sign-in factor routes (`/api/evermatter/access/factors/**`,
 * `/passkey/**` and `/second-step/**`). Every call is same-origin; a mutation carries the CSRF
 * header of the session that the request's cookies name: the owner session's when this browser
 * holds one, else the recovery session's (`sign-in-factor-cookies.ts` picks the actor the same way).
 */

import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import {
  browserCookie,
  csrfCookie,
  csrfHeaders,
  HostedBrowserError,
  type HostedErrorBody,
} from "@/lib/exomem-hosted/hosted-browser";
import { RECOVERY_CSRF_COOKIE } from "@/lib/exomem-hosted/renamed-cookies";
import type { SecondStepView } from "@/lib/exomem-hosted/second-step";
import type { SecurityCard } from "@/lib/exomem-hosted/security-card";

export type { SecondStepView, SecurityCard };
export type PasskeyKind = "passkey" | "security_key";
export type CodeKeyInput = { kind: "recovery" | "contact"; version: number; publicKey: string };

const TIMEOUT_MS = 15_000;

function csrfHeader(): Record<string, string> {
  const csrf = csrfCookie() || browserCookie(RECOVERY_CSRF_COOKIE.name);
  return csrf ? csrfHeaders(csrf) : {};
}

function errorBody(body: unknown): HostedErrorBody {
  const error = (body as { error?: Partial<HostedErrorBody> } | null)?.error;
  return {
    code: typeof error?.code === "string" ? error.code : "REQUEST_FAILED",
    message: typeof error?.message === "string" ? error.message : "That didn’t finish. Try again.",
    remediation: typeof error?.remediation === "string" ? error.remediation : undefined,
  };
}

/** One factor route. A refusal throws `HostedBrowserError` with the route's code; no answer throws `TypeError`. */
async function factorCall<T extends Record<string, unknown>>(
  path: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "POST",
  body?: Record<string, unknown>
): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" ? {} : csrfHeader()),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !parsed || parsed.success !== true) {
    throw new HostedBrowserError(errorBody(parsed), response.status);
  }
  return parsed as T;
}

/** The error code of a refusal, or null when the answer never came. */
export function refusalCode(error: unknown): string | null {
  return error instanceof HostedBrowserError ? error.code : null;
}

// --- Home ---

export type FactorsRead = {
  /** The account the session belongs to: the client derives recovery and contact codes for it. */
  tenantId: string | null;
  card: SecurityCard;
  factorsOn: boolean;
  /** The reset setting on, the keys side's records wired and its lock off (the loss warning). */
  resetAvailable: boolean;
  passkeysOffered: boolean;
  /**
   * The relying party and the account's WebAuthn user handle, which the signal calls need.
   * Null when passkeys are not offered; Home then sends no WebAuthn signal.
   */
  webauthn: { rpId: string; userHandle: string } | null;
};

export async function readFactors(): Promise<FactorsRead> {
  const body = await factorCall<Record<string, unknown>>("/api/evermatter/access/factors", "GET");
  const webauthn = body.webauthn as { rpId?: unknown; userHandle?: unknown } | null | undefined;
  return {
    tenantId: typeof body.tenantId === "string" ? body.tenantId : null,
    card: body.card as SecurityCard,
    factorsOn: body.factorsOn === true,
    resetAvailable: body.resetAvailable === true,
    passkeysOffered: body.passkeysOffered === true,
    webauthn:
      typeof webauthn?.rpId === "string" && typeof webauthn.userHandle === "string"
        ? { rpId: webauthn.rpId, userHandle: webauthn.userHandle }
        : null,
  };
}

export async function registrationOptions(
  kind: PasskeyKind
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialCreationOptionsJSON }>(
      "/api/evermatter/access/factors/passkeys/options",
      "POST",
      { kind }
    )
  ).options;
}

/** Answers the new owner session's destination when the save ended a recovery. */
export type FactorSaved = { recovered: boolean };

export async function savePasskey(input: {
  response: RegistrationResponseJSON;
  kind: PasskeyKind;
  recoveryCodeKey: CodeKeyInput | null;
}): Promise<FactorSaved & { passkeyId: string }> {
  const body = await factorCall<{ passkeyId: string; status?: string }>(
    "/api/evermatter/access/factors/passkeys",
    "POST",
    {
      response: input.response,
      kind: input.kind,
      ...(input.recoveryCodeKey ? { recoveryCodeKey: input.recoveryCodeKey } : {}),
    }
  );
  return { passkeyId: body.passkeyId, recovered: body.status === "recovered" };
}

export async function renamePasskey(id: string, name: string): Promise<void> {
  await factorCall(`/api/evermatter/access/factors/passkeys/${encodeURIComponent(id)}`, "PATCH", {
    name,
  });
}

export async function removePasskey(id: string): Promise<void> {
  await factorCall(`/api/evermatter/access/factors/passkeys/${encodeURIComponent(id)}`, "DELETE");
}

export type AppEnrolment = {
  authenticatorId: string;
  uri: string;
  secretText: string;
  expiresAt: string;
};

export async function startApp(): Promise<AppEnrolment> {
  const body = await factorCall<AppEnrolment>("/api/evermatter/access/factors/app", "POST");
  return {
    authenticatorId: body.authenticatorId,
    uri: body.uri,
    secretText: body.secretText,
    expiresAt: body.expiresAt,
  };
}

export async function confirmApp(
  authenticatorId: string,
  code: string,
  recoveryCodeKey: CodeKeyInput | null
): Promise<FactorSaved> {
  const body = await factorCall<{ status?: string }>(
    "/api/evermatter/access/factors/app/confirm",
    "POST",
    {
      code,
      authenticatorId,
      ...(recoveryCodeKey ? { recoveryCodeKey } : {}),
    }
  );
  return { recovered: body.status === "recovered" };
}

export async function removeApp(): Promise<void> {
  await factorCall("/api/evermatter/access/factors/app", "DELETE");
}

export async function checkOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/evermatter/access/factors/check/options"
    )
  ).options;
}

export async function checkPasskey(response: AuthenticationResponseJSON): Promise<void> {
  await factorCall("/api/evermatter/access/factors/check/passkey", "POST", { response });
}

export async function checkApp(code: string): Promise<void> {
  await factorCall("/api/evermatter/access/factors/check/app", "POST", { code });
}

export async function sendEmailCheck(): Promise<{ expiresAt: string }> {
  const body = await factorCall<{ expiresAt: string }>(
    "/api/evermatter/access/factors/email-check"
  );
  return { expiresAt: body.expiresAt };
}

export async function passEmailCheck(code: string): Promise<void> {
  await factorCall("/api/evermatter/access/factors/email-check/pass", "POST", { code });
}

export async function addCodeKey(key: CodeKeyInput): Promise<void> {
  await factorCall("/api/evermatter/access/factors/code-keys", "POST", { key });
}

export async function replaceCodeKeys(keys: CodeKeyInput[]): Promise<void> {
  await factorCall("/api/evermatter/access/factors/code-keys", "PUT", { codeKeys: keys });
}

export async function revokeCodeKey(id: string): Promise<void> {
  await factorCall(`/api/evermatter/access/factors/code-keys/${encodeURIComponent(id)}`, "DELETE");
}

export async function recoverySessionChallenge(): Promise<string> {
  return (
    await factorCall<{ challenge: string }>(
      "/api/evermatter/access/factors/recovery/code-key/challenge"
    )
  ).challenge;
}

/** One code key's signature over a challenge; a recovery sends one per active key in one call. */
export type CodeKeySignature = { codeKeyId: string; signature: string };

export async function proveCodeInRecovery(input: {
  challenge: string;
  signatures: CodeKeySignature[];
}): Promise<void> {
  await factorCall("/api/evermatter/access/factors/recovery/code-key", "POST", input);
}

export async function endRecoverySession(): Promise<void> {
  await factorCall("/api/evermatter/access/factors/recovery/sign-out");
}

/** Hides the recommendation to add a second factor, on every device; answers when it was hidden. */
export async function dismissRecommendation(): Promise<{ dismissedAt: string }> {
  const body = await factorCall<{ dismissedAt: string }>(
    "/api/evermatter/access/factors/recommendation/dismiss"
  );
  return { dismissedAt: body.dismissedAt };
}

/** Closes the notice that a recovery disconnected the account's apps. */
export async function acknowledgeRecovery(): Promise<void> {
  await factorCall("/api/evermatter/access/factors/recovery/acknowledge");
}

// --- Sign-in ---

/** Where the browser goes after a sign-in: a same-origin path the server chose. */
export type SignedIn = { destination: string };

export async function signInOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/evermatter/access/passkey/options"
    )
  ).options;
}

export async function signInWithPasskey(
  response: AuthenticationResponseJSON,
  formNonce: string | null
): Promise<SignedIn> {
  const body = await factorCall<{ destination: string }>("/api/evermatter/access/passkey", "POST", {
    response,
    ...(formNonce ? { formNonce } : {}),
  });
  return { destination: body.destination };
}

export async function readSecondStep(): Promise<SecondStepView> {
  return (
    await factorCall<{ secondStep: SecondStepView }>("/api/evermatter/access/second-step", "GET")
  ).secondStep;
}

export async function secondStepOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/evermatter/access/second-step/passkey/options"
    )
  ).options;
}

export async function secondStepPasskey(response: AuthenticationResponseJSON): Promise<SignedIn> {
  return {
    destination: (
      await factorCall<{ destination: string }>(
        "/api/evermatter/access/second-step/passkey",
        "POST",
        {
          response,
        }
      )
    ).destination,
  };
}

/**
 * A locked app's correct code can cancel a waiting reset instead of signing in — the route then
 * answers `reset: "cancelled"` with no session (`add-sign-in-reset` decision 3).
 */
export type SecondStepAppAnswer =
  | { signedIn: SignedIn; resetCancelled: false }
  | { signedIn: null; resetCancelled: true };

export async function secondStepApp(code: string): Promise<SecondStepAppAnswer> {
  const body = await factorCall<{ destination?: string; reset?: string }>(
    "/api/evermatter/access/second-step/app",
    "POST",
    { code }
  );
  return body.reset === "cancelled"
    ? { signedIn: null, resetCancelled: true }
    : { signedIn: { destination: body.destination! }, resetCancelled: false };
}

// --- Sign-in reset ---

/** The reset the second step may start or finish, after its emailed code (add-sign-in-reset). */
export async function startSignInReset(): Promise<{ requestedAt: string; dueAt: string }> {
  return (
    await factorCall<{ reset: { requestedAt: string; dueAt: string } }>(
      "/api/evermatter/access/reset"
    )
  ).reset;
}

export async function finishSignInReset(): Promise<SignedIn> {
  return {
    destination: (
      await factorCall<{ destination: string }>("/api/evermatter/access/reset/finish")
    ).destination,
  };
}

/** What the emailed link's cancel page shows: the reset's times and the proofs the account holds. */
export type ResetCancelView = {
  state: "waiting" | "cancelled" | "expired" | "finished";
  requestedAt: string;
  dueAt: string;
  closesAt: string;
  endedAt: string | null;
  proofs: { passkey: boolean; app: boolean; codeKeys: { id: string; version: number }[] };
};

export async function readResetCancel(token: string): Promise<ResetCancelView> {
  return (
    await factorCall<{ reset: ResetCancelView }>(
      `/api/evermatter/access/reset/cancel?token=${encodeURIComponent(token)}`,
      "GET"
    )
  ).reset;
}

/** "cancelled" when a waiting reset ended; "ended" when the token named a reset already over. */
export type ResetCancelOutcome = "cancelled" | "ended";

export async function cancelReset(token: string): Promise<ResetCancelOutcome> {
  return (
    await factorCall<{ reset: ResetCancelOutcome }>(
      "/api/evermatter/access/reset/cancel",
      "POST",
      { token }
    )
  ).reset;
}

export async function resetCancelPasskeyOptions(
  token: string
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/evermatter/access/reset/cancel/passkey/options",
      "POST",
      { token }
    )
  ).options;
}

export async function cancelResetWithPasskey(
  token: string,
  response: AuthenticationResponseJSON
): Promise<ResetCancelOutcome> {
  return (
    await factorCall<{ reset: ResetCancelOutcome }>(
      "/api/evermatter/access/reset/cancel/passkey",
      "POST",
      { token, response }
    )
  ).reset;
}

export async function cancelResetWithApp(token: string, code: string): Promise<ResetCancelOutcome> {
  return (
    await factorCall<{ reset: ResetCancelOutcome }>(
      "/api/evermatter/access/reset/cancel/app",
      "POST",
      { token, code }
    )
  ).reset;
}

export async function resetCancelCodeChallenge(token: string): Promise<RecoveryChallenge> {
  const body = await factorCall<{
    tenantId?: unknown;
    challenge: string;
    codeKeys: { id: string; version: number }[];
  }>("/api/evermatter/access/reset/cancel/code-key/challenge", "POST", { token });
  return {
    tenantId: typeof body.tenantId === "string" ? body.tenantId : null,
    challenge: body.challenge,
    codeKeys: body.codeKeys,
  };
}

export async function cancelResetWithCode(
  token: string,
  challenge: string,
  signatures: CodeKeySignature[]
): Promise<ResetCancelOutcome> {
  return (
    await factorCall<{ reset: ResetCancelOutcome }>(
      "/api/evermatter/access/reset/cancel/code-key",
      "POST",
      { token, challenge, signatures }
    )
  ).reset;
}

/** The owner's "Cancel the reset" on Home (add-sign-in-reset decision 3). */
export async function cancelResetFromHome(): Promise<void> {
  await factorCall("/api/evermatter/access/factors/reset/cancel");
}

export type RecoveryChallenge = {
  /** The account the codes are derived for; null only if the answer lacks it. */
  tenantId: string | null;
  challenge: string;
  codeKeys: { id: string; version: number }[];
};

export async function secondStepRecoveryChallenge(): Promise<RecoveryChallenge> {
  const body = await factorCall<{
    tenantId?: unknown;
    challenge: string;
    codeKeys: { id: string; version: number }[];
  }>("/api/evermatter/access/second-step/recovery/challenge");
  return {
    tenantId: typeof body.tenantId === "string" ? body.tenantId : null,
    challenge: body.challenge,
    codeKeys: body.codeKeys,
  };
}

/** The page cannot tell which code it holds, so it sends a signature for every active key at once. */
export async function recover(signatures: CodeKeySignature[]): Promise<SignedIn> {
  return {
    destination: (
      await factorCall<{ destination: string }>(
        "/api/evermatter/access/second-step/recovery",
        "POST",
        {
          signatures,
        }
      )
    ).destination,
  };
}
