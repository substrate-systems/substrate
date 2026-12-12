/** The dark-launch switch for every tenant-lock route and behaviour. */
export function tenantLockEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.EXOMEM_TENANT_LOCK?.trim().toLowerCase() === "true";
}
