/**
 * The WebAuthn ceremonies, through @simplewebauthn/browser, and the outcome a page acts on.
 * The library maps each `navigator.credentials` failure to a `WebAuthnError`; a page only needs
 * to know whether the person stopped it, whether passkeys cannot run in this window, or whether
 * it failed (design decision 11's fallbacks follow the last two).
 */

import { useSyncExternalStore } from "react";
import {
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  getBrowserCapabilities,
  sendSignal,
  startAuthentication,
  startRegistration,
  WebAuthnAbortService,
  WebAuthnError,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialHint,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import { refusalCode } from "./factor-api";

/**
 * stopped: the person closed the prompt, or no passkey answered in time (both are
 * `NotAllowedError`, which WebAuthn deliberately does not tell apart) · unavailable: this window
 * cannot run passkeys · aborted: the page cancelled it · duplicate: the authenticator already
 * holds a passkey for this account · failed: anything else.
 */
export type CeremonyFailure = "stopped" | "unavailable" | "aborted" | "duplicate" | "failed";

export class CeremonyError extends Error {
  constructor(readonly failure: CeremonyFailure) {
    super(failure);
  }
}

function failureOf(error: unknown): CeremonyFailure {
  if (error instanceof WebAuthnError) {
    if (error.code === "ERROR_CEREMONY_ABORTED") return "aborted";
    if (error.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") return "duplicate";
    if (error.code === "ERROR_INVALID_DOMAIN" || error.code === "ERROR_INVALID_RP_ID")
      return "unavailable";
    const cause = error.cause as { name?: string } | undefined;
    if (cause?.name === "NotAllowedError") return "stopped";
    if (cause?.name === "NotSupportedError" || cause?.name === "SecurityError")
      return "unavailable";
    return "failed";
  }
  if (error instanceof Error) {
    if (error.name === "NotAllowedError") return "stopped";
    if (error.name === "AbortError") return "aborted";
    if (error.name === "NotSupportedError" || error.name === "SecurityError") return "unavailable";
    // The library throws a plain Error when the browser has no WebAuthn at all.
    if (!browserSupportsWebAuthn()) return "unavailable";
  }
  return "failed";
}

/** Whether this window can run a passkey ceremony at all (an in-app web view often cannot). */
export function webAuthnRuns(): boolean {
  return browserSupportsWebAuthn();
}

const unchanging = () => () => {};
const notOnServer = () => false;

/** `webAuthnRuns()` for a component: false in the server render, the browser's answer after hydration. */
export function useWebAuthnRuns(): boolean {
  return useSyncExternalStore(unchanging, webAuthnRuns, notOnServer);
}

/**
 * Whether a passkey on another device (a phone's QR code) can work here. "unknown" is a yes:
 * the browser may still offer it, and trying costs one prompt.
 */
export async function hybridMayWork(): Promise<boolean> {
  if (!browserSupportsWebAuthn()) return false;
  try {
    return (await getBrowserCapabilities()).hybridTransport !== "unsupported";
  } catch {
    return true;
  }
}

export async function autofillRuns(): Promise<boolean> {
  try {
    return await browserSupportsWebAuthnAutofill();
  } catch {
    return false;
  }
}

/** A modal ceremony, or the email field's autofill when `autofill` is set. */
export async function authenticate(
  optionsJSON: PublicKeyCredentialRequestOptionsJSON,
  options: { autofill?: boolean; hints?: PublicKeyCredentialHint[] } = {}
): Promise<AuthenticationResponseJSON> {
  // Hints guide only the browser's prompt; the server's verification does not read them.
  const withHints = options.hints ? { ...optionsJSON, hints: options.hints } : optionsJSON;
  try {
    return await startAuthentication({
      optionsJSON: withHints,
      useBrowserAutofill: options.autofill ?? false,
    });
  } catch (error) {
    throw new CeremonyError(failureOf(error));
  }
}

export async function register(
  optionsJSON: PublicKeyCredentialCreationOptionsJSON
): Promise<RegistrationResponseJSON> {
  try {
    return await startRegistration({ optionsJSON });
  } catch (error) {
    throw new CeremonyError(failureOf(error));
  }
}

/** Ends a waiting ceremony, such as autofill when the page moves on. */
export function cancelCeremony(): void {
  WebAuthnAbortService.cancelCeremony();
}

/**
 * Tells the browser's passkey provider that the server holds no such credential, so the
 * provider can hide it (WebAuthn §5.1.10). Best effort: a browser without the signal ignores it.
 */
export function signalUnknownCredential(rpID: string, credentialID: string): void {
  void sendSignal({ signalName: "unknownCredential", rpID, credentialID }).catch(() => undefined);
}

/**
 * Sends a passkey's assertion; when the server answers that it no longer knows the credential
 * (revoked, or its account deleted), tells the provider so it stops offering it, then rethrows.
 */
export async function sendAssertion<T>(
  options: PublicKeyCredentialRequestOptionsJSON,
  response: AuthenticationResponseJSON,
  send: () => Promise<T>
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (refusalCode(error) === "PASSKEY_UNKNOWN" && options.rpId)
      signalUnknownCredential(options.rpId, response.id);
    throw error;
  }
}

/** Tells the provider which of the account's passkeys the server still accepts. Best effort. */
export function signalAcceptedCredentials(
  rpID: string,
  userID: string,
  credentialIDs: string[]
): void {
  void sendSignal({
    signalName: "allAcceptedCredentials",
    rpID,
    userID,
    allAcceptedCredentialIDs: credentialIDs,
  }).catch(() => undefined);
}

/** Tells the provider the account's current name, after an email change. Best effort. */
export function signalUserDetails(rpID: string, userID: string, email: string): void {
  void sendSignal({
    signalName: "currentUserDetails",
    rpID,
    userID,
    userName: email,
    userDisplayName: email,
  }).catch(() => undefined);
}
