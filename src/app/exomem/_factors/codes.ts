/**
 * Recovery and contact codes in the browser, through decision 6's one derivation module. A code
 * is minted, shown, typed back and turned into its public key here; only the key, its version and
 * signatures leave the page.
 */

import {
  codeKeyPublicKey,
  decodeCode,
  mintCode,
  signCodeChallenge,
} from "@/lib/exomem-hosted/code-key-derivation";
import type { CodeKeyInput } from "./factor-api";

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(text: string): Uint8Array {
  const out = new Uint8Array(text.length / 2);
  for (let index = 0; index < out.length; index += 1)
    out[index] = parseInt(text.slice(index * 2, index * 2 + 2), 16);
  return out;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

export { mintCode };

/** Whether a typed code has the code's shape (26 Base32 characters); checked before any request. */
export function codeShapeValid(typed: string): boolean {
  return decodeCode(typed) !== null;
}

/** The same code, ignoring the spaces, hyphens and case a person may type. */
export function sameCode(typed: string, minted: string): boolean {
  const a = decodeCode(typed);
  const b = decodeCode(minted);
  return a !== null && b !== null && a.every((byte, index) => byte === b[index]);
}

export async function codeKeyFor(
  typed: string,
  tenantId: string,
  kind: CodeKeyInput["kind"],
  version: number
): Promise<CodeKeyInput | null> {
  const publicKey = await codeKeyPublicKey(typed, tenantId, version);
  return publicKey ? { kind, version, publicKey: hex(publicKey) } : null;
}

/** Recovery from the second step signs the 32 challenge bytes that the route gives in hex. */
export async function signHexChallenge(
  typed: string,
  tenantId: string,
  version: number,
  challengeHex: string
): Promise<string | null> {
  const signature = await signCodeChallenge(typed, tenantId, version, fromHex(challengeHex));
  return signature ? base64url(signature) : null;
}

/**
 * A recovery session signs the SHA-256 of its ceremony challenge's bytes (the route's
 * `factors/recovery/code-key/challenge` answer is base64url).
 */
export async function signSessionChallenge(
  typed: string,
  tenantId: string,
  version: number,
  challenge: string
): Promise<string | null> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64url(challenge)));
  const signature = await signCodeChallenge(typed, tenantId, version, digest);
  return signature ? base64url(signature) : null;
}
