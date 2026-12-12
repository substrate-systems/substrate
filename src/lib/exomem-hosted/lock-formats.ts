/**
 * Tenant-lock version 1 byte formats shared by the browser modules and the server. This module
 * is browser-safe: it imports nothing platform-specific.
 */

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** WebAuthn PRF `eval.first` for one per-credential salt (60 bytes). */
export function prfEvalInput(salt: Uint8Array): Uint8Array {
  if (salt.length !== 32) throw new Error("tenant-lock PRF salt must be 32 bytes");
  return concat([utf8("evermatter/lock/v1/prf-eval"), Uint8Array.of(0), salt]);
}

/** The message the password check key signs for one one-use password-unlock challenge. */
export function passwordCheckMessage(challenge: Uint8Array, cellId: string): Uint8Array {
  if (challenge.length !== 32) throw new Error("tenant-lock password challenge must be 32 bytes");
  return concat([
    utf8("evermatter/lock/v1/password-check"),
    Uint8Array.of(0),
    challenge,
    utf8(cellId),
    utf8("password_unlock"),
  ]);
}
