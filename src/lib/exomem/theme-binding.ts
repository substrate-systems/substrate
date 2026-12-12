import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { THEME_COOKIE_PREFIX } from "@/lib/exomem-hosted/renamed-cookies";

/** A cosmetic binding; neither the CSRF token nor its authentication digest is persisted here. */
export function themeBindingFromCsrfDigest(csrfDigest: Uint8Array): string {
  return bytesToHex(sha256(utf8ToBytes(`exomem-theme-v2:${bytesToHex(csrfDigest)}`)));
}

export function themeBindingFromCsrfToken(csrfToken: string): string {
  return csrfToken ? themeBindingFromCsrfDigest(sha256(utf8ToBytes(csrfToken))) : "";
}

/** The snapshot cookie's names for a binding: the current one and the one before the rename. */
export function exomemThemeCookieName(binding: string): { name: string; legacy: string } {
  return {
    name: `${THEME_COOKIE_PREFIX.name}${binding}`,
    legacy: `${THEME_COOKIE_PREFIX.legacy}${binding}`,
  };
}
