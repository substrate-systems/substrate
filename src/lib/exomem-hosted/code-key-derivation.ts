/**
 * Decision 6's code-key derivation, the one client module that turns a recovery or contact code
 * into its sign-in key pair. The keys side derives the same way and checks the same vectors, so a
 * code serves both. The code never leaves the browser: the server stores only the public key and
 * verifies signatures (`code-key-verify.ts`).
 *
 * Browser-safe: `@noble/hashes` for HKDF and `@noble/ed25519`'s async calls, which use WebCrypto's
 * SHA-512, so no global hash configuration is needed.
 */

import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

const CODE_KEY_INFO_LABEL = "evermatter/lock/v1/signin/code";
const CODE_CHALLENGE_LABEL = "evermatter/signin/v1/code-challenge";
const CODE_BYTES = 16;
const CODE_CHARACTERS = 26;
// RFC 4648's Base32 alphabet, a closed set the specification fixes.
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
// Decision 6 step 1: the separators a person may type, removed before decoding.
const TYPED_SEPARATORS = new Set([" ", "\t", "\n", "\r", "-"]);

const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function uuidBytes(tenantId: string): Uint8Array {
  const hex = tenantId.replaceAll("-", "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error("tenant ID must be a UUID");
  const out = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1)
    out[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return out;
}

function u32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 1 || value > 0xffffffff)
    throw new Error("version must be a positive u32");
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

/** Steps 1 and 2: the code's 16 bytes, or null for a code the derivation refuses. */
export function decodeCode(typed: string): Uint8Array | null {
  let normal = "";
  for (const character of typed) {
    if (TYPED_SEPARATORS.has(character)) continue;
    normal += character >= "a" && character <= "z" ? character.toUpperCase() : character;
  }
  if (normal.length !== CODE_CHARACTERS) return null;
  const out = new Uint8Array(CODE_BYTES);
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (const character of normal) {
    const value = BASE32_ALPHABET.indexOf(character);
    if (value < 0) return null;
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[written] = (buffer >> bits) & 0xff;
      written += 1;
    }
    buffer &= (1 << bits) - 1;
  }
  // 26 characters carry 130 bits; the last two must be zero.
  if (buffer !== 0) return null;
  return out;
}

/** A new code: 16 random bytes in 26 Base32 characters, grouped by four for reading. */
export function mintCode(
  random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)
): string {
  const bytes = random(new Uint8Array(CODE_BYTES));
  let buffer = 0;
  let bits = 0;
  let text = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += BASE32_ALPHABET[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  text += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return text.match(/.{1,4}/g)!.join("-");
}

/** Step 3: the 32-byte Ed25519 seed of a decoded code for one account and version. */
export function codeKeySeed(code: Uint8Array, tenantId: string, version: number): Uint8Array {
  const info = concat(
    encoder.encode(CODE_KEY_INFO_LABEL),
    new Uint8Array([0]),
    uuidBytes(tenantId),
    u32(version)
  );
  return hkdf(sha256, code, new Uint8Array(32), info, 32);
}

/** Step 5's signed message, shared with the server's verification. */
export function codeChallengeMessage(
  tenantId: string,
  version: number,
  challenge: Uint8Array
): Uint8Array {
  if (challenge.length !== 32) throw new Error("challenge must be 32 bytes");
  return concat(
    encoder.encode(CODE_CHALLENGE_LABEL),
    new Uint8Array([0]),
    uuidBytes(tenantId),
    u32(version),
    challenge
  );
}

/** Step 4: the public key that sign-in stores for a typed code, or null when the code is refused. */
export async function codeKeyPublicKey(
  typed: string,
  tenantId: string,
  version: number
): Promise<Uint8Array | null> {
  const code = decodeCode(typed);
  return code ? getPublicKeyAsync(codeKeySeed(code, tenantId, version)) : null;
}

/** Step 5: the signature that proves the typed code over a recovery challenge, or null when refused. */
export async function signCodeChallenge(
  typed: string,
  tenantId: string,
  version: number,
  challenge: Uint8Array
): Promise<Uint8Array | null> {
  const code = decodeCode(typed);
  if (!code) return null;
  return signAsync(
    codeChallengeMessage(tenantId, version, challenge),
    codeKeySeed(code, tenantId, version)
  );
}
