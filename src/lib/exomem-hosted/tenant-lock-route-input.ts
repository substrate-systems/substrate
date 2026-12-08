import { z } from "zod";
import type { CeremonyProof } from "./ceremony-proof";
import { exomemErrors } from "./errors";

const PROOF = z.strictObject({
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
});

export function proofField(value: unknown): CeremonyProof {
  const parsed = PROOF.safeParse(value);
  if (!parsed.success) throw exomemErrors.invalidRequest();
  return parsed.data;
}

export function cellIdField(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z2-7]{16}$/.test(value)) throw exomemErrors.invalidRequest();
  return value;
}
