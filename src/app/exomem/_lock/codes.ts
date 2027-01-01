/**
 * Recovery and contact codes as tenant-lock wraps: the code file, the code wrap and the saved-code
 * check. Decoding and the sign-in key go through the one derivation module (`code-key-derivation.ts`
 * via `_factors/codes.ts`); this module adds only the wrap side.
 */

import { decodeCode } from "@/lib/exomem-hosted/code-key-derivation";
import { codeKeyFor, mintCode } from "../_factors/codes";
import type { CodeKeyInput } from "../_factors/factor-api";
import { base64url, fromBase64url, openCheckedWrap, sealWrap } from "./lock-format";

export type CodeKind = CodeKeyInput["kind"];

const PURPOSE = { recovery: "recovery_code", contact: "contact_code" } as const;
const TITLE = { recovery: "Evermatter recovery code", contact: "Evermatter contact code" } as const;
// The wording is fixed by the shared v1 vectors and the design's D3 "Version 1 byte formats": "a code", not "this code".
const DISCLOSURE =
  "Anyone with a code and access to your email can sign in as you and read your memory.";

export function codeFileName(kind: CodeKind): string {
  return kind === "recovery" ? "evermatter-recovery-code.txt" : "evermatter-contact-code.txt";
}

/** The code file and the printed text: the same UTF-8 lines with LF endings. */
export function codeFileText(input: {
  kind: CodeKind;
  email: string;
  code: string;
  created: Date;
}): string {
  return [
    TITLE[input.kind],
    `Account: ${input.email}`,
    `Code: ${input.code}`,
    `Created: ${input.created.toISOString().slice(0, 10)} (UTC)`,
    DISCLOSURE,
    "",
  ].join("\n");
}

/** An uploaded file yields only the value of its `Code:` line, or null. */
export function codeFromFile(text: string): string | null {
  const line = text.split("\n").find((entry) => entry.replace(/\r$/, "").startsWith("Code: "));
  return line ? line.replace(/\r$/, "").slice("Code: ".length) : null;
}

/** A new code with its wrap of the root and the sign-in key it will register, for an enrolLockWrap call. */
export async function mintCodeWrap(input: {
  kind: CodeKind;
  root: Uint8Array;
  cellId: string;
  rootKeyVersion: number;
  tenantId: string;
  codeKeyVersion: number;
}): Promise<{ code: string; wrap: string; codeKey: CodeKeyInput }> {
  const code = mintCode();
  const bytes = decodeCode(code)!;
  const wrap = await sealWrap({
    purpose: PURPOSE[input.kind],
    ikm: bytes,
    root: input.root,
    cellId: input.cellId,
    version: input.rootKeyVersion,
  });
  const codeKey = (await codeKeyFor(code, input.tenantId, input.kind, input.codeKeyVersion))!;
  return { code, wrap: base64url(wrap), codeKey };
}

/** Unwraps a code wrap with a typed code and checks the key-check value; null when anything differs. */
export async function openCodeWrap(input: {
  kind: CodeKind;
  typed: string;
  wrap: string;
  keyCheckValue: string;
  cellId: string;
  rootKeyVersion: number;
}): Promise<Uint8Array | null> {
  const bytes = decodeCode(input.typed);
  if (!bytes) return null;
  return openCheckedWrap({
    purpose: PURPOSE[input.kind],
    ikm: bytes,
    wrap: fromBase64url(input.wrap),
    cellId: input.cellId,
    version: input.rootKeyVersion,
    keyCheckValue: fromBase64url(input.keyCheckValue),
  });
}

/**
 * The saved-code check: the typed or uploaded code must unwrap the exact wrap bytes about to be
 * stored (key-check value included) and derive the exact sign-in public key about to be registered.
 * A string comparison with the minted code is not this check.
 */
export async function savedCodeMatches(input: {
  kind: CodeKind;
  typed: string;
  wrap: string;
  keyCheckValue: string;
  cellId: string;
  rootKeyVersion: number;
  tenantId: string;
  codeKey: CodeKeyInput;
}): Promise<boolean> {
  if (input.codeKey.kind !== input.kind) return false;
  const root = await openCodeWrap(input);
  if (!root) return false;
  root.fill(0);
  const derived = await codeKeyFor(input.typed, input.tenantId, input.kind, input.codeKey.version);
  return derived !== null && derived.publicKey === input.codeKey.publicKey;
}
