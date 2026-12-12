import { createPublicKey, verify } from "node:crypto";

// The DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410); Node imports a raw key only this way.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Pure Ed25519 (RFC 8032) verification of a raw 32-byte public key with Node's `crypto`. */
export function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]),
      format: "der",
      type: "spki",
    });
    return verify(null, message, key, signature);
  } catch {
    return false;
  }
}
