// The OAuth scope names. They hold no Node imports, so the consent page can read them.
//
// A closed set that this authorization server defines and documents, so a fixed map is sound here.
// Clients see and request the Evermatter names. Grants, token families, tokens, service credentials
// and consent continuations store the legacy names, and the gateway checks those: keeping the
// stored form needs no rewrite of live rows and no second spelling in every check.

/** The scopes that discovery, the bearer challenge and token responses name. */
export const ADVERTISED_SCOPES = ["evermatter.read", "evermatter.write", "offline_access"] as const;

/** The read and write scopes as grants and tokens store them. */
export const STORED_READ = "exomem.read";
export const STORED_WRITE = "exomem.write";
export type StoredScope = typeof STORED_READ | typeof STORED_WRITE;

const STORED_BY_REQUESTED: ReadonlyMap<string, StoredScope | "offline_access"> = new Map([
  ["evermatter.read", STORED_READ],
  ["evermatter.write", STORED_WRITE],
  // Connections authorized before the Evermatter names keep requesting these.
  [STORED_READ, STORED_READ],
  [STORED_WRITE, STORED_WRITE],
  ["offline_access", "offline_access"],
]);

const PUBLIC_BY_STORED: ReadonlyMap<string, string> = new Map([
  [STORED_READ, "evermatter.read"],
  [STORED_WRITE, "evermatter.write"],
]);

/** The stored form of a requested scope, either spelling; null for a scope this server lacks. */
export function storedScope(requested: string): StoredScope | "offline_access" | null {
  return STORED_BY_REQUESTED.get(requested) ?? null;
}

/** The name a client sees for a stored scope. */
export function publicScope(stored: string): string {
  return PUBLIC_BY_STORED.get(stored) ?? stored;
}
