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

/** The client-side password-strength floor, in estimated guesses. */
export function tenantLockPasswordFloorGuesses(env: Env = process.env): number {
  const raw = env.EXOMEM_TENANT_LOCK_PASSWORD_FLOOR_GUESSES;
  if (raw === undefined || raw.trim() === "") return 1e10;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1e10) throw exomemErrors.cloudConfigurationInvalid();
  return parsed;
}
