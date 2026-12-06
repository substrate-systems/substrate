/**
 * The browser's side of the sign-in factor routes (`/api/exomem/access/factors/**`,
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
  HostedBrowserError,
  type HostedErrorBody,
} from "@/lib/exomem-hosted/hosted-browser";
import type { SecondStepView } from "@/lib/exomem-hosted/second-step";
import type { SecurityCard } from "@/lib/exomem-hosted/security-card";

export type { SecondStepView, SecurityCard };
export type PasskeyKind = "passkey" | "security_key";
export type CodeKeyInput = { kind: "recovery" | "contact"; version: number; publicKey: string };

const OWNER_CSRF_COOKIE = "exomem_csrf";
const RECOVERY_CSRF_COOKIE = "exomem_recovery_csrf";
const TIMEOUT_MS = 15_000;

function csrfHeader(): Record<string, string> {
  const csrf = browserCookie(OWNER_CSRF_COOKIE) || browserCookie(RECOVERY_CSRF_COOKIE);
  return csrf ? { "x-exomem-csrf": csrf } : {};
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
export async function factorCall<T extends Record<string, unknown>>(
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
  card: SecurityCard;
  factorsOn: boolean;
  passkeysOffered: boolean;
  /**
   * The relying party and the account's WebAuthn user handle, which the signal calls need.
   * The route does not answer them yet (reported against task 7.3); until it does, Home sends
   * no `allAcceptedCredentials` or `currentUserDetails` signal.
   */
  webauthn: { rpId: string; userHandle: string } | null;
};

export async function readFactors(): Promise<FactorsRead> {
  const body = await factorCall<Record<string, unknown>>("/api/exomem/access/factors", "GET");
  const webauthn = body.webauthn as { rpId?: unknown; userHandle?: unknown } | undefined;
  return {
    card: body.card as SecurityCard,
    factorsOn: body.factorsOn === true,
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
      "/api/exomem/access/factors/passkeys/options",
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
    "/api/exomem/access/factors/passkeys",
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
  await factorCall(`/api/exomem/access/factors/passkeys/${encodeURIComponent(id)}`, "PATCH", {
    name,
  });
}

export async function removePasskey(id: string): Promise<void> {
  await factorCall(`/api/exomem/access/factors/passkeys/${encodeURIComponent(id)}`, "DELETE");
}

export type AppEnrolment = {
  authenticatorId: string;
  uri: string;
  secretText: string;
  expiresAt: string;
};

export async function startApp(): Promise<AppEnrolment> {
  const body = await factorCall<AppEnrolment>("/api/exomem/access/factors/app", "POST");
  return {
    authenticatorId: body.authenticatorId,
    uri: body.uri,
    secretText: body.secretText,
    expiresAt: body.expiresAt,
  };
}

export async function confirmApp(
  code: string,
  recoveryCodeKey: CodeKeyInput | null
): Promise<FactorSaved> {
  const body = await factorCall<{ status?: string }>(
    "/api/exomem/access/factors/app/confirm",
    "POST",
    {
      code,
      ...(recoveryCodeKey ? { recoveryCodeKey } : {}),
    }
  );
  return { recovered: body.status === "recovered" };
}

export async function removeApp(): Promise<void> {
  await factorCall("/api/exomem/access/factors/app", "DELETE");
}

export async function checkOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/exomem/access/factors/check/options"
    )
  ).options;
}

export async function checkPasskey(response: AuthenticationResponseJSON): Promise<void> {
  await factorCall("/api/exomem/access/factors/check/passkey", "POST", { response });
}

export async function checkApp(code: string): Promise<void> {
  await factorCall("/api/exomem/access/factors/check/app", "POST", { code });
}

export async function sendEmailCheck(): Promise<{ expiresAt: string }> {
  const body = await factorCall<{ expiresAt: string }>("/api/exomem/access/factors/email-check");
  return { expiresAt: body.expiresAt };
}

export async function passEmailCheck(code: string): Promise<void> {
  await factorCall("/api/exomem/access/factors/email-check/pass", "POST", { code });
}

export async function addCodeKey(key: CodeKeyInput): Promise<void> {
  await factorCall("/api/exomem/access/factors/code-keys", "POST", { key });
}

export async function replaceCodeKeys(keys: CodeKeyInput[]): Promise<void> {
  await factorCall("/api/exomem/access/factors/code-keys", "PUT", { codeKeys: keys });
}

export async function revokeCodeKey(id: string): Promise<void> {
  await factorCall(`/api/exomem/access/factors/code-keys/${encodeURIComponent(id)}`, "DELETE");
}

export async function recoverySessionChallenge(): Promise<string> {
  return (
    await factorCall<{ challenge: string }>(
      "/api/exomem/access/factors/recovery/code-key/challenge"
    )
  ).challenge;
}

export async function proveCodeInRecovery(input: {
  challenge: string;
  codeKeyId: string;
  signature: string;
}): Promise<void> {
  await factorCall("/api/exomem/access/factors/recovery/code-key", "POST", input);
}

export async function endRecoverySession(): Promise<void> {
  await factorCall("/api/exomem/access/factors/recovery/sign-out");
}

// --- Sign-in ---

/** Where the browser goes after a sign-in: a same-origin path the server chose. */
export type SignedIn = { destination: string };

export async function signInOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/exomem/access/passkey/options"
    )
  ).options;
}

export async function signInWithPasskey(
  response: AuthenticationResponseJSON,
  formNonce: string | null
): Promise<SignedIn> {
  const body = await factorCall<{ destination: string }>("/api/exomem/access/passkey", "POST", {
    response,
    ...(formNonce ? { formNonce } : {}),
  });
  return { destination: body.destination };
}

export async function readSecondStep(): Promise<SecondStepView> {
  return (await factorCall<{ secondStep: SecondStepView }>("/api/exomem/access/second-step", "GET"))
    .secondStep;
}

export async function secondStepOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return (
    await factorCall<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/exomem/access/second-step/passkey/options"
    )
  ).options;
}

export async function secondStepPasskey(response: AuthenticationResponseJSON): Promise<SignedIn> {
  return {
    destination: (
      await factorCall<{ destination: string }>("/api/exomem/access/second-step/passkey", "POST", {
        response,
      })
    ).destination,
  };
}

export async function secondStepApp(code: string): Promise<SignedIn> {
  return {
    destination: (
      await factorCall<{ destination: string }>("/api/exomem/access/second-step/app", "POST", {
        code,
      })
    ).destination,
  };
}

export type RecoveryChallenge = {
  /** Null when the route does not name the account (see the change's task 5.5). */
  tenantId: string | null;
  challenge: string;
  codeKeys: { id: string; version: number }[];
};

export async function secondStepRecoveryChallenge(): Promise<RecoveryChallenge> {
  const body = await factorCall<{
    tenantId?: unknown;
    challenge: string;
    codeKeys: { id: string; version: number }[];
  }>("/api/exomem/access/second-step/recovery/challenge");
  return {
    tenantId: typeof body.tenantId === "string" ? body.tenantId : null,
    challenge: body.challenge,
    codeKeys: body.codeKeys,
  };
}

export async function recover(codeKeyId: string, signature: string): Promise<SignedIn> {
  return {
    destination: (
      await factorCall<{ destination: string }>("/api/exomem/access/second-step/recovery", "POST", {
        codeKeyId,
        signature,
      })
    ).destination,
  };
}
