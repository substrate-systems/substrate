/**
 * The only place a tenant-lock passkey evaluates WebAuthn PRF. Registration only asks whether PRF
 * exists; unlock and the enrolment double-unlock evaluate it here, keep the output in the page and
 * strip every extension output before an assertion goes back to the server.
 */

import {
  base64URLStringToBuffer,
  browserSupportsWebAuthn,
  bufferToBase64URLString,
  WebAuthnAbortService,
  type AuthenticationExtensionsClientOutputs,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { prfEvalInput } from "@/lib/exomem-hosted/lock-formats";
import { base64url, fromBase64url, keyCheckValue, openCheckedWrap, sealWrap } from "./lock-format";
import { passkeyLockOptions, unlockWithPasskeyAssertion, type LockAppCodes } from "./lock-api";

export type PasskeyPrfFailure =
  | "prf_missing"
  | "prf_wrong_size"
  | "credential_mismatch"
  | "user_not_verified"
  | "wrap_mismatch";

export type PasskeyPrfResult<T> =
  | { ok: true; value: T }
  | { ok: false; failure: PasskeyPrfFailure };

function refused<T>(failure: PasskeyPrfFailure): PasskeyPrfResult<T> {
  return { ok: false, failure };
}

type PrfValuesJSON = { first?: unknown; second?: unknown };
type PrfInputsJSON = {
  eval?: PrfValuesJSON;
  evalByCredential?: Record<string, PrfValuesJSON>;
};
type PrfInputsBytes = {
  eval?: { first: Uint8Array<ArrayBuffer> };
  evalByCredential?: Record<string, { first: Uint8Array<ArrayBuffer> }>;
};

function byteCopy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

function extensionBytes(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value === "string") return byteCopy(fromBase64url(value));
  if (value instanceof ArrayBuffer) return byteCopy(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return byteCopy(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return null;
}

function prfValuesBytes(
  values: PrfValuesJSON | undefined
): { first: Uint8Array<ArrayBuffer> } | null {
  const first = values?.first === undefined ? null : extensionBytes(values.first);
  // `second` is deliberately never carried: no tenant-lock ceremony uses it, and it is secret output.
  return first ? { first } : null;
}

/**
 * Converts the JSON request options into WebAuthn bytes. startAuthentication converts the challenge
 * and credential IDs but passes extension inputs through as strings, so PRF evaluation needs this.
 */
export function requestOptionsWithPrfBytes(
  optionsJSON: PublicKeyCredentialRequestOptionsJSON,
  evalInput?: Uint8Array
): PublicKeyCredentialRequestOptions {
  const sourceExtensions = (optionsJSON.extensions ?? {}) as Record<string, unknown> & {
    prf?: PrfInputsJSON;
  };
  const prf: PrfInputsBytes = {};
  if (evalInput) {
    prf.eval = { first: byteCopy(evalInput) };
  } else if (sourceExtensions.prf) {
    const direct = prfValuesBytes(sourceExtensions.prf.eval);
    if (direct) prf.eval = direct;
    if (sourceExtensions.prf.evalByCredential) {
      const byCredential = Object.fromEntries(
        Object.entries(sourceExtensions.prf.evalByCredential).flatMap(([credentialId, values]) => {
          const converted = prfValuesBytes(values);
          return converted ? [[credentialId, converted]] : [];
        })
      );
      if (Object.keys(byCredential).length > 0) prf.evalByCredential = byCredential;
    }
  }

  const extensions = { ...sourceExtensions } as Record<string, unknown>;
  delete extensions.prf;
  if (Object.keys(prf).length > 0) extensions.prf = prf;

  return {
    ...optionsJSON,
    challenge: base64URLStringToBuffer(optionsJSON.challenge),
    allowCredentials: optionsJSON.allowCredentials?.map((credential) => ({
      ...credential,
      id: base64URLStringToBuffer(credential.id),
      type: credential.type as PublicKeyCredentialType,
      transports: credential.transports as AuthenticatorTransport[] | undefined,
    })),
    extensions: extensions as AuthenticationExtensionsClientInputs,
  };
}

function attachment(value: string | null): AuthenticatorAttachment | undefined {
  return value === "platform" || value === "cross-platform" ? value : undefined;
}

/** Serializes the authenticator answer exactly as SimpleWebAuthn does, before PRF is stripped. */
function assertionToJSON(credential: PublicKeyCredential): AuthenticationResponseJSON {
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: bufferToBase64URLString(credential.rawId),
    response: {
      authenticatorData: bufferToBase64URLString(response.authenticatorData),
      clientDataJSON: bufferToBase64URLString(response.clientDataJSON),
      signature: bufferToBase64URLString(response.signature),
      ...(response.userHandle ? { userHandle: bufferToBase64URLString(response.userHandle) } : {}),
    },
    type: credential.type as PublicKeyCredentialType,
    clientExtensionResults:
      credential.getClientExtensionResults() as AuthenticationExtensionsClientOutputs,
    ...(attachment(credential.authenticatorAttachment)
      ? { authenticatorAttachment: attachment(credential.authenticatorAttachment) }
      : {}),
  };
}

/** Removes the whole PRF extension output tree. The server refuses an assertion that carries it. */
export function stripPrf(response: AuthenticationResponseJSON): AuthenticationResponseJSON {
  const extensions = { ...response.clientExtensionResults } as Record<string, unknown>;
  delete extensions.prf;
  return {
    ...response,
    clientExtensionResults: extensions as AuthenticationExtensionsClientOutputs,
  };
}

function bufferSourceBytes(value: unknown): Uint8Array | null {
  if (!value) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

type PrfAssertion = {
  credentialId: string;
  prfOutput: Uint8Array;
  response: AuthenticationResponseJSON;
};

function promptSignal(dialog?: AbortSignal): AbortSignal {
  const browser = WebAuthnAbortService.createNewAbortSignal();
  if (!dialog) return browser;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([browser, dialog]);

  // Older browsers must still stop the prompt on close or when another ceremony starts.
  if (dialog.aborted) return dialog;
  const prompt = new AbortController();
  for (const source of [browser, dialog]) {
    source.addEventListener("abort", () => prompt.abort(source.reason), {
      once: true,
      signal: prompt.signal,
    });
  }
  return prompt.signal;
}

async function evaluatePrfAssertion(
  optionsJSON: PublicKeyCredentialRequestOptionsJSON,
  evalInput?: Uint8Array,
  signal?: AbortSignal
): Promise<PasskeyPrfResult<PrfAssertion>> {
  if (!browserSupportsWebAuthn()) throw new Error("WebAuthn is not supported in this browser");
  const publicKey = requestOptionsWithPrfBytes(optionsJSON, evalInput);
  const credential = (await navigator.credentials.get({
    publicKey,
    signal: promptSignal(signal),
  })) as PublicKeyCredential | null;
  if (!credential) return refused("prf_missing");
  // Both enrolment assertions need the user-verified flag (bit 2 of the authenticator data's flags);
  // the server checks the one it receives, this checks the first, which never leaves the page.
  const flags = new Uint8Array(
    (credential.response as AuthenticatorAssertionResponse).authenticatorData
  )[32];
  if (flags === undefined || (flags & 0x04) === 0) return refused("user_not_verified");
  const first = (
    credential.getClientExtensionResults() as {
      prf?: { results?: { first?: unknown } };
    }
  ).prf?.results?.first;
  const output = bufferSourceBytes(first);
  if (!output) return refused("prf_missing");
  if (output.length !== 32) return refused("prf_wrong_size");
  return {
    ok: true,
    value: {
      credentialId: credential.id,
      prfOutput: output,
      response: stripPrf(assertionToJSON(credential)),
    },
  };
}

export type UnlockedPasskeyWrap = {
  root: Uint8Array;
  wrapId: string;
  rootKeyVersion: number;
};

/** Unlocks the cell root with one passkey PRF assertion; the PRF output never leaves this page. */
export async function unlockPasskeyWrap(
  input: { cellId: string } & LockAppCodes,
  signal?: AbortSignal
): Promise<PasskeyPrfResult<UnlockedPasskeyWrap>> {
  const options = await passkeyLockOptions({ cellId: input.cellId, purpose: "unlock" });
  signal?.throwIfAborted();
  const assertion = await evaluatePrfAssertion(options, undefined, signal);
  signal?.throwIfAborted();
  if (!assertion.ok) return assertion;

  const served = await unlockWithPasskeyAssertion({
    cellId: input.cellId,
    response: assertion.value.response,
    totpCode: input.totpCode,
    nextTotpCode: input.nextTotpCode,
  });
  signal?.throwIfAborted();
  const root = await openCheckedWrap({
    purpose: "prf_passkey",
    ikm: assertion.value.prfOutput,
    wrap: fromBase64url(served.wrap as string),
    cellId: input.cellId,
    version: served.rootKeyVersion as number,
    keyCheckValue: fromBase64url(served.keyCheckValue as string),
  });
  if (!root) return refused("wrap_mismatch");
  return {
    ok: true,
    value: {
      root,
      wrapId: served.wrapId as string,
      rootKeyVersion: served.rootKeyVersion as number,
    },
  };
}

export type EnrolledPasskeyWrap = {
  wrap: string;
  prfSalt: string;
  credentialId: string;
  response: AuthenticationResponseJSON;
};

/**
 * The enrolment double-unlock: two independent fresh assertions prove the same PRF output before
 * the caller signs and submits the wrap. Nothing is submitted here.
 */
export async function enrolPasskeyWrap(
  input: {
    credentialId: string;
    root: Uint8Array;
    cellId: string;
    version: number;
  },
  signal?: AbortSignal
): Promise<PasskeyPrfResult<EnrolledPasskeyWrap>> {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const evalInput = prfEvalInput(salt);
  const firstOptions = await passkeyLockOptions({
    cellId: input.cellId,
    purpose: "enrol",
    credentialId: input.credentialId,
  });
  signal?.throwIfAborted();
  const first = await evaluatePrfAssertion(firstOptions, evalInput, signal);
  signal?.throwIfAborted();
  if (!first.ok) return first;
  if (first.value.credentialId !== input.credentialId) return refused("credential_mismatch");

  const wrap = await sealWrap({
    purpose: "prf_passkey",
    ikm: first.value.prfOutput,
    root: input.root,
    cellId: input.cellId,
    version: input.version,
  });

  signal?.throwIfAborted();
  const secondOptions = await passkeyLockOptions({
    cellId: input.cellId,
    purpose: "enrol",
    credentialId: input.credentialId,
  });
  signal?.throwIfAborted();
  const second = await evaluatePrfAssertion(secondOptions, evalInput, signal);
  signal?.throwIfAborted();
  if (!second.ok) return second;
  if (second.value.credentialId !== input.credentialId) return refused("credential_mismatch");
  const opened = await openCheckedWrap({
    purpose: "prf_passkey",
    ikm: second.value.prfOutput,
    wrap,
    cellId: input.cellId,
    version: input.version,
    keyCheckValue: keyCheckValue(input.root, input.cellId, input.version),
  });
  if (!opened) return refused("wrap_mismatch");

  return {
    ok: true,
    value: {
      wrap: base64url(wrap),
      prfSalt: base64url(salt),
      credentialId: input.credentialId,
      response: second.value.response,
    },
  };
}
