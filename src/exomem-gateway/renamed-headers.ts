/**
 * One internal header's two spellings through the Evermatter rename. Cells and
 * installed clients on releases before the rename read only `x-exomem-*`, so
 * until they are gone the gateway stamps and relays every internal header it
 * owns under both spellings, and a caller's copy is refused under either
 * (forbidden-headers.ts).
 *
 * `name` is the current spelling, `legacy` the one from before the rename —
 * the same convention `renamed-cookies.ts` uses for the browser's cookies.
 */
export type RenamedHeader = { readonly name: string; readonly legacy: string };

/** The pair for an internal header named by its pre-rename spelling. */
export function renamedHeader(legacy: `x-exomem-${string}`): RenamedHeader {
  return { name: `x-evermatter-${legacy.slice("x-exomem-".length)}`, legacy };
}

/**
 * The pair for a client-visible header whose legacy spelling carries no `x-`
 * marker (`Exomem-Upload-*`); the cell's own wire_headers maps it the same way.
 */
export function renamedBareHeader(legacy: `exomem-${string}`): RenamedHeader {
  return { name: `evermatter-${legacy.slice("exomem-".length)}`, legacy };
}

/** Sets one value under both spellings — an old-release cell reads only the legacy one. */
export function setRenamed(headers: Headers, renamed: RenamedHeader, value: string): void {
  headers.set(renamed.name, value);
  headers.set(renamed.legacy, value);
}

/** Clears the header under both spellings. */
export function deleteRenamed(headers: Headers, renamed: RenamedHeader): void {
  headers.delete(renamed.name);
  headers.delete(renamed.legacy);
}

/** Marks a response whose two spellings of one header disagree. */
export const RENAMED_HEADER_CONFLICT = Symbol("renamed-header-conflict");

/**
 * A cell response header's value under either spelling: equal values merge,
 * absent is null, and a disagreement is RENAMED_HEADER_CONFLICT, which its
 * caller answers as the response's own malformed-answer refusal.
 */
export function readRenamed(
  headers: Headers,
  renamed: RenamedHeader
): string | null | typeof RENAMED_HEADER_CONFLICT {
  const current = headers.get(renamed.name);
  const legacy = headers.get(renamed.legacy);
  if (current !== null && legacy !== null && current !== legacy) {
    return RENAMED_HEADER_CONFLICT;
  }
  return current ?? legacy;
}
