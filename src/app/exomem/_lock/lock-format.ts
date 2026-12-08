/**
 * Tenant-lock version 1 key derivations and wrap envelope in the browser, as the design's
 * "Version 1 byte formats" table fixes them. The cell root key and every derived key stay in the
 * page; only wraps, salts, public keys and the key-check value leave it.
 *
 * HKDF runs through `@noble/hashes` (as the sign-in code key does), AES-256-GCM through WebCrypto.
 */

import { getPublicKeyAsync } from "@noble/ed25519";
import { identityToRecipient } from "age-encryption";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const WRAP_FORMAT = 1;
export const WRAP_BYTES = 61;
export const ROOT_BYTES = 32;

export type WrapPurpose = "prf_passkey" | "password" | "recovery_code" | "contact_code";
export type ContentPurpose = "inner-layer" | "media-bundle";

const LABELS = {
  prfWrap: "evermatter/lock/v1/wrap/prf",
  passwordWrap: "evermatter/lock/v1/wrap/password",
  passwordCheck: "evermatter/lock/v1/check/password",
  codeWrap: "evermatter/lock/v1/wrap/code",
  ceremony: "evermatter/lock/v1/ceremony",
  escrow: "evermatter/lock/v1/escrow",
  kcv: "evermatter/lock/v1/kcv",
  wrapAad: "evermatter/lock/v1/wrap-aad",
  content: "evermatter/lock/v1/content/",
} as const;

const WRAP_LABEL: Record<WrapPurpose, string> = {
  prf_passkey: LABELS.prfWrap,
  password: LABELS.passwordWrap,
  recovery_code: LABELS.codeWrap,
  contact_code: LABELS.codeWrap,
};

const encoder = new TextEncoder();
const ZERO_SALT = new Uint8Array(32);

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 1 || value > 0xffffffff)
    throw new Error("tenant-lock key version must be a positive u32");
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

/** The cell ID as its 16 ASCII bytes, never normalised. */
function cellIdBytes(cellId: string): Uint8Array {
  if (!/^[a-z2-7]{16}$/.test(cellId))
    throw new Error("tenant-lock cell ID must be 16 characters of [a-z2-7]");
  return encoder.encode(cellId);
}

function requireLength(bytes: Uint8Array, length: number, what: string): void {
  if (bytes.length !== length) throw new Error(`tenant-lock ${what} must be ${length} bytes`);
}

/** HKDF info for a cell-bound label: label, 00, cell ID, version (u32 BE). */
export function cellInfo(label: string, cellId: string, version: number): Uint8Array {
  return concat(encoder.encode(label), Uint8Array.of(0), cellIdBytes(cellId), u32(version));
}

function derive(
  ikm: Uint8Array,
  label: string,
  cellId: string,
  version: number
): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hkdf(sha256, ikm, ZERO_SALT, cellInfo(label, cellId, version), 32));
}

/** The additional data that binds a wrap to its purpose, cell and key version. */
export function wrapAad(
  purpose: WrapPurpose,
  cellId: string,
  version: number
): Uint8Array<ArrayBuffer> {
  return concat(
    encoder.encode(LABELS.wrapAad),
    Uint8Array.of(0, WRAP_FORMAT),
    encoder.encode(purpose),
    Uint8Array.of(0),
    cellIdBytes(cellId),
    u32(version)
  );
}

/** The 32-byte wrap key for one purpose from its input key material (PRF output, Argon2id output or code bytes). */
export function wrapKeyBytes(
  purpose: WrapPurpose,
  ikm: Uint8Array,
  cellId: string,
  version: number
): Uint8Array<ArrayBuffer> {
  requireLength(
    ikm,
    purpose === "recovery_code" || purpose === "contact_code" ? 16 : 32,
    "wrap input"
  );
  return derive(ikm, WRAP_LABEL[purpose], cellId, version);
}

async function aesKey(
  raw: Uint8Array<ArrayBuffer>,
  usage: "encrypt" | "decrypt"
): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [usage]);
}

/** Wraps the root: 01 || nonce(12) || ciphertext(32) || tag(16). `nonce` is for fixed test inputs only. */
export async function sealWrap(input: {
  purpose: WrapPurpose;
  ikm: Uint8Array;
  root: Uint8Array;
  cellId: string;
  version: number;
  nonce?: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  requireLength(input.root, ROOT_BYTES, "cell root key");
  const nonce = Uint8Array.from(input.nonce ?? crypto.getRandomValues(new Uint8Array(12)));
  requireLength(nonce, 12, "wrap nonce");
  const key = await aesKey(
    wrapKeyBytes(input.purpose, input.ikm, input.cellId, input.version),
    "encrypt"
  );
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: wrapAad(input.purpose, input.cellId, input.version),
      },
      key,
      Uint8Array.from(input.root)
    )
  );
  return concat(Uint8Array.of(WRAP_FORMAT), nonce, sealed);
}

/**
 * Unwraps the root, or returns null when the envelope is malformed or fails authentication (a wrong
 * secret, cell, purpose or version). The caller then compares the key-check value.
 */
export async function openWrap(input: {
  purpose: WrapPurpose;
  ikm: Uint8Array;
  wrap: Uint8Array;
  cellId: string;
  version: number;
}): Promise<Uint8Array | null> {
  if (input.wrap.length !== WRAP_BYTES || input.wrap[0] !== WRAP_FORMAT) return null;
  const key = await aesKey(
    wrapKeyBytes(input.purpose, input.ikm, input.cellId, input.version),
    "decrypt"
  );
  try {
    const root = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: Uint8Array.from(input.wrap.subarray(1, 13)),
          additionalData: wrapAad(input.purpose, input.cellId, input.version),
        },
        key,
        Uint8Array.from(input.wrap.subarray(13))
      )
    );
    return root.length === ROOT_BYTES ? root : null;
  } catch {
    return null;
  }
}

const BECH32_ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values: readonly number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let index = 0; index < 5; index += 1) {
      if ((top >>> index) & 1) checksum ^= BECH32_GENERATORS[index]!;
    }
  }
  return checksum;
}

function convertToWords(bytes: Uint8Array): number[] {
  const words: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((accumulator >>> bits) & 31);
    }
  }
  if (bits > 0) words.push((accumulator << (5 - bits)) & 31);
  return words;
}

/** The age-rules bech32 encoding of a 32-byte X25519 scalar, without depending on a secret key generator. */
export function ageSecretKeyIdentity(scalar: Uint8Array): string {
  requireLength(scalar, 32, "age identity scalar");
  const hrp = "age-secret-key-";
  const expanded = [...hrp].map((char) => char.charCodeAt(0) >>> 5);
  expanded.push(0);
  for (const char of hrp) expanded.push(char.charCodeAt(0) & 31);
  const words = convertToWords(scalar);
  const polymod = bech32Polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, index) => (polymod >>> (5 * (5 - index))) & 31);
  return `${hrp}1${[...words, ...checksum].map((word) => BECH32_ALPHABET[word]).join("")}`.toUpperCase();
}

/** The escrow recipient: the recipient half of the root-derived X25519 age identity. */
export async function escrowRecipient(
  root: Uint8Array,
  cellId: string,
  version: number
): Promise<string> {
  requireLength(root, ROOT_BYTES, "cell root key");
  const scalar = derive(root, LABELS.escrow, cellId, version);
  const identity = ageSecretKeyIdentity(scalar);
  scalar.fill(0);
  return identityToRecipient(identity);
}

/** The key-check value: the first 16 bytes of the root's `kcv` output. */
export function keyCheckValue(root: Uint8Array, cellId: string, version: number): Uint8Array {
  requireLength(root, ROOT_BYTES, "cell root key");
  return derive(root, LABELS.kcv, cellId, version).subarray(0, 16);
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index]! ^ b[index]!;
  return diff === 0;
}

/** Unwraps and checks the key-check value; null on any mismatch, so no wrong root goes further. */
export async function openCheckedWrap(input: {
  purpose: WrapPurpose;
  ikm: Uint8Array;
  wrap: Uint8Array;
  cellId: string;
  version: number;
  keyCheckValue: Uint8Array;
}): Promise<Uint8Array | null> {
  const root = await openWrap(input);
  if (!root) return null;
  return sameBytes(keyCheckValue(root, input.cellId, input.version), input.keyCheckValue)
    ? root
    : null;
}

/** The cell ceremony key pair's RFC 8032 seed. */
export function ceremonySeed(root: Uint8Array, cellId: string, version: number): Uint8Array {
  requireLength(root, ROOT_BYTES, "cell root key");
  return derive(root, LABELS.ceremony, cellId, version);
}

export async function ceremonyPublicKey(
  root: Uint8Array,
  cellId: string,
  version: number
): Promise<Uint8Array> {
  return getPublicKeyAsync(ceremonySeed(root, cellId, version));
}

/** The password check key pair's RFC 8032 seed, from the same Argon2id output as the password wrap key. */
export function passwordCheckSeed(
  argon2Output: Uint8Array,
  cellId: string,
  version: number
): Uint8Array {
  requireLength(argon2Output, 32, "Argon2id output");
  return derive(argon2Output, LABELS.passwordCheck, cellId, version);
}

/** A content key: exactly the two version 1 purposes, each from the cell root. */
export function contentKey(
  root: Uint8Array,
  purpose: ContentPurpose,
  cellId: string,
  version: number
): Uint8Array {
  if (purpose !== "inner-layer" && purpose !== "media-bundle")
    throw new Error("unknown tenant-lock content purpose");
  requireLength(root, ROOT_BYTES, "cell root key");
  return derive(root, `${LABELS.content}${purpose}`, cellId, version);
}

/** The inner-layer passphrase: 64 lowercase hex characters, no trailing newline. */
export function innerLayerPassphrase(root: Uint8Array, cellId: string, version: number): string {
  return Array.from(contentKey(root, "inner-layer", cellId, version), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

export function newRoot(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(ROOT_BYTES));
}

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}
