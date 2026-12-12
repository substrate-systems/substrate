import { z } from "zod";
import { exomemErrors } from "./errors";

type Env = Record<string, string | undefined>;

function integerInRange(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum)
    throw exomemErrors.cloudConfigurationInvalid();
  return parsed;
}

/** The per-account password-check budget in each 24-hour window. */
export function tenantLockPasswordBudget(env: Env = process.env): number {
  return integerInRange(env.EXOMEM_TENANT_LOCK_PASSWORD_BUDGET, 10, 3, 50);
}

/**
 * Hours a request without a secret waits before it may run: 7 days by default, never under 3 days.
 * A value below the floor throws rather than clamping, so a bad setting refuses to start a wait;
 * the upper bound only catches a unit mistake such as minutes typed as hours.
 */
export function tenantLockWaitHours(env: Env = process.env): number {
  return integerInRange(env.EXOMEM_TENANT_LOCK_WAIT_HOURS, 168, 72, 720);
}

/**
 * Hours the assistant-reply notice runs after a ceremony operation or a used wait. A missing,
 * invalid or out-of-range value falls back to the default: the notice must never switch off.
 */
export function tenantLockNoticeHours(env: Env = process.env): number {
  const raw = env.EXOMEM_TENANT_LOCK_NOTICE_HOURS;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 720 ? parsed : 72;
}

/** The client-side password-strength floor, in estimated guesses. */
export function tenantLockPasswordFloorGuesses(env: Env = process.env): number {
  const raw = env.EXOMEM_TENANT_LOCK_PASSWORD_FLOOR_GUESSES;
  if (raw === undefined || raw.trim() === "") return 1e10;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1e10) throw exomemErrors.cloudConfigurationInvalid();
  return parsed;
}

const zeroAaguid = "00000000-0000-0000-0000-000000000000";

const testedEntrySchema = z
  .strictObject({
    aaguid: z.string().uuid(),
    provider: z.string().min(1),
    securityKey: z.boolean(),
    browsers: z.array(z.string().min(1)).min(1),
  })
  .refine((entry) => entry.aaguid.toLowerCase() !== zeroAaguid);

const denyEntrySchema = z
  .strictObject({
    aaguid: z.string().uuid().optional(),
    attachment: z.enum(["platform", "cross-platform"]).optional(),
    transportsIncludeAny: z.array(z.string().min(1)).min(1).optional(),
    transportsIncludeNone: z.array(z.string().min(1)).min(1).optional(),
    browser: z.string().min(1).optional(),
    reason: z.string().min(1),
  })
  .refine(
    (entry) =>
      entry.aaguid !== undefined ||
      entry.attachment !== undefined ||
      entry.transportsIncludeAny !== undefined ||
      entry.transportsIncludeNone !== undefined ||
      entry.browser !== undefined
  );

const passkeyPolicySchema = z.strictObject({
  tested: z.array(testedEntrySchema),
  deny: z.array(denyEntrySchema),
});

export type TenantLockPasskeyPolicy = z.infer<typeof passkeyPolicySchema>;

/** Deployment policy for PRF passkey enrolment: qualified providers and known-bad cases. */
export function tenantLockPasskeyPolicy(env: Env = process.env): TenantLockPasskeyPolicy {
  const raw = env.EXOMEM_TENANT_LOCK_PASSKEY_POLICY;
  if (raw === undefined || raw.trim() === "") return { tested: [], deny: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw exomemErrors.cloudConfigurationInvalid();
  }
  const result = passkeyPolicySchema.safeParse(parsed);
  if (!result.success) throw exomemErrors.cloudConfigurationInvalid();
  return result.data;
}
