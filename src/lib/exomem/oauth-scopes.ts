// The OAuth scope names. They hold no Node imports, so the consent page can read them.
//
// A closed set that this authorization server defines and documents, so a fixed map is sound here.
// The Evermatter path names the Evermatter scopes; the legacy path keeps the legacy names, so a
// connection that holds the legacy issuer sees no change. Both paths accept either spelling.
// Grants, token families, tokens, service credentials and consent continuations store the legacy
// names, and the gateway checks those: keeping the stored form needs no rewrite of live rows and
// no second spelling in every check.
import { LEGACY_OAUTH_PATH, OAUTH_PATH, type OAuthPath } from "./oauth-paths";

/** The read and write scopes as grants and tokens store them. */
export const STORED_READ = "exomem.read";
export const STORED_WRITE = "exomem.write";
export type StoredScope = typeof STORED_READ | typeof STORED_WRITE;

const EVERMATTER_NAME_BY_STORED: ReadonlyMap<string, string> = new Map([
  [STORED_READ, "evermatter.read"],
  [STORED_WRITE, "evermatter.write"],
]);

const STORED_BY_REQUESTED: ReadonlyMap<string, StoredScope | "offline_access"> = new Map([
  ...[...EVERMATTER_NAME_BY_STORED].map(([stored, name]) => [name, stored as StoredScope] as const),
  [STORED_READ, STORED_READ],
  [STORED_WRITE, STORED_WRITE],
  ["offline_access", "offline_access"],
]);

/** The stored form of a requested scope, either spelling; null for a scope this server lacks. */
export function storedScope(requested: string): StoredScope | "offline_access" | null {
  return STORED_BY_REQUESTED.get(requested) ?? null;
}

/** The name a client of `path` sees for a stored scope. */
export function publicScope(stored: string, path: OAuthPath = OAUTH_PATH): string {
  if (path === LEGACY_OAUTH_PATH) return stored;
  return EVERMATTER_NAME_BY_STORED.get(stored) ?? stored;
}

/** The scopes that discovery and the bearer challenge name for the issuer at `path`. */
export function advertisedScopes(path: OAuthPath = OAUTH_PATH): string[] {
  return [STORED_READ, STORED_WRITE, "offline_access"].map((scope) => publicScope(scope, path));
}

/** The `invalid_scope` text for a client of `path`. */
export function scopeRequiredMessage(path: OAuthPath = OAUTH_PATH): string {
  return `Evermatter Cloud needs both ${publicScope(STORED_READ, path)} and ${publicScope(STORED_WRITE, path)}`;
}
