/**
 * What every sign-in factor route shares (decisions 4 and 15): the same-origin guard on verify and
 * factor-changing routes, a bounded JSON body with known keys, no-store answers, the safe error
 * body, and one timing event per answer for the per-route latency budget.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { CODE_KEY_KINDS, type CeremonyProof } from "./ceremony-proof";
import { readOptionalBoundedJson } from "./bounded-json";
import { CANCEL_CODE_KEY_VERSIONS, type CancelCodeKeySignature, type CodeKeySignature } from "./code-keys";
import { exomemErrors } from "./errors";
import { accessErrorResponse, emitAccessEvent, newRequestId, readBoundedJsonRequest } from "./http";
import { validOrigin } from "./oauth-consent";
import { LOCK_APP_CODE_KEYS, lockAppCodesField, proofField } from "./tenant-lock-route-input";
import type { LockAppCodes } from "./tenant-lock-totp";

const MAX_BODY_BYTES = 16 * 1024;

export const NO_STORE = { "cache-control": "no-store" } as const;

function durationBucket(elapsedMs: number): string {
  return elapsedMs < 100 ? "lt_100ms" : elapsedMs < 300 ? "lt_300ms" : elapsedMs < 1_000 ? "lt_1s" : "ge_1s";
}

/**
 * Runs one factor route. `sameOrigin` routes refuse a cross-site request before any work; every
 * answer, a refusal included, emits `access.factor_route.served` with the route's fixed name.
 */
export async function factorRoute(
  request: Request,
  route: string,
  options: { sameOrigin: boolean },
  handle: (requestId: string) => Promise<NextResponse>
): Promise<NextResponse> {
  const requestId = newRequestId();
  const started = performance.now();
  let response: NextResponse;
  try {
    if (options.sameOrigin && !validOrigin(request)) throw exomemErrors.csrfRejected();
    response = await handle(requestId);
  } catch (error) {
    response = accessErrorResponse({ error, event: "access.request.denied", requestId });
  }
  response.headers.set("cache-control", "no-store");
  emitAccessEvent({
    event: "access.factor_route.served",
    outcome: response.status < 400 ? "succeeded" : "denied",
    requestId,
    requestClass: route,
    durationBucket: durationBucket(performance.now() - started),
  });
  return response;
}

function knownKeys(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key))) {
    throw exomemErrors.invalidRequest();
  }
  return input as Record<string, unknown>;
}

/** A bounded JSON object whose keys are all in `keys`; anything else is an invalid request. */
export async function readFactorBody(request: Request, keys: readonly string[]): Promise<Record<string, unknown>> {
  return knownKeys(await readBoundedJsonRequest(request, MAX_BODY_BYTES), keys);
}

/**
 * A factor removal's optional `{proof, totpCode, nextTotpCode}` body. No body is no proof and no
 * code: removals sent none before the tenant lock, and the change's own gate decides what it needs.
 */
export async function readFactorRemoval(
  request: Request
): Promise<{ proof: CeremonyProof | null } & LockAppCodes> {
  const input = await readOptionalBoundedJson(request, MAX_BODY_BYTES);
  if (input === undefined) return { proof: null };
  const body = knownKeys(input, ["proof", ...LOCK_APP_CODE_KEYS]);
  return {
    proof: body.proof === undefined ? null : proofField(body.proof),
    ...lockAppCodesField(body),
  };
}

export function stringField(body: Record<string, unknown>, key: string, options: { optional?: boolean } = {}): string | null {
  const value = body[key];
  if (value === undefined || value === null) {
    if (options.optional) return null;
    throw exomemErrors.invalidRequest();
  }
  if (typeof value !== "string" || value.length === 0) throw exomemErrors.invalidRequest();
  return value;
}

const UUID_FIELD = z.uuid();

/** A row ID from the path or the body; a malformed one is an invalid request, never a query error. */
export function uuidValue(value: unknown): string {
  const parsed = UUID_FIELD.safeParse(value);
  if (!parsed.success) throw exomemErrors.invalidRequest();
  return parsed.data.toLowerCase();
}

// One signature per active code key, and an account holds at most one active key of each kind.
const CODE_KEY_SIGNATURES = z
  .array(
    z.strictObject({
      codeKeyId: z.uuid(),
      // An Ed25519 signature: 64 bytes as unpadded base64url.
      signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    })
  )
  .min(1)
  .max(CODE_KEY_KINDS.length)
  .refine((entries) => new Set(entries.map((entry) => entry.codeKeyId.toLowerCase())).size === entries.length);

/** `signatures`: `[{codeKeyId, signature}]`, the typed code's signature with each active code key. */
export function codeKeySignaturesField(body: Record<string, unknown>): CodeKeySignature[] {
  const parsed = CODE_KEY_SIGNATURES.safeParse(body.signatures);
  if (!parsed.success) throw exomemErrors.invalidRequest();
  return parsed.data.map((entry) => ({
    codeKeyId: entry.codeKeyId.toLowerCase(),
    signature: Buffer.from(entry.signature, "base64url"),
  }));
}

// One signature per version of the cancel page's fixed challenge set — the page never sees a key id.
const CANCEL_CODE_KEY_SIGNATURES = z
  .array(
    z.strictObject({
      version: z.number().int().min(1).max(0xffffffff),
      // An Ed25519 signature: 64 bytes as unpadded base64url.
      signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    })
  )
  .min(1)
  .max(CANCEL_CODE_KEY_VERSIONS.length)
  .refine((entries) => new Set(entries.map((entry) => entry.version)).size === entries.length);

/** `signatures`: `[{version, signature}]`, the typed code's signature under each offered version. */
export function cancelCodeKeySignaturesField(body: Record<string, unknown>): CancelCodeKeySignature[] {
  const parsed = CANCEL_CODE_KEY_SIGNATURES.safeParse(body.signatures);
  if (!parsed.success) throw exomemErrors.invalidRequest();
  return parsed.data.map((entry) => ({
    version: entry.version,
    signature: Buffer.from(entry.signature, "base64url"),
  }));
}

/** A WebAuthn response object as the browser library sends it; the library checks its shape. */
export function credentialField<T>(body: Record<string, unknown>, key = "response"): T {
  const value = body[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw exomemErrors.invalidRequest();
  return value as T;
}

export function json(body: Record<string, unknown>, requestId: string, status = 200): NextResponse {
  return NextResponse.json({ success: true, ...body, requestId }, { status, headers: NO_STORE });
}
