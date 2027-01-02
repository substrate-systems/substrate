import { randomUUID } from "node:crypto";
import {
  newestActiveAlarm,
  proveControlRoundTrip,
  readHealthProof,
  saveHealthProof,
  type HealthComponent,
} from "./functional-health-store";

export function healthFreshnessSeconds(component: HealthComponent): number {
  // Defaults follow the scheduler cadence; operators can tune freshness through configuration. The
  // memory check runs every 15 minutes, so its proof outlives two missed runs, as control's does.
  const defaults = { control: 180, email: 3600, memory: 2700 };
  const value = Number(
    process.env[`EXOMEM_HEALTH_${component.toUpperCase()}_FRESHNESS_SECONDS`] ?? defaults[component]
  );
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("INVALID_HEALTH_FRESHNESS");
  return component === "email" ? Math.min(value, 3600) : value;
}

/** How long a queued email may stay ready but unsent before the email proof fails. Five minutes by default. */
export function healthEmailOverdueSeconds(): number {
  const value = Number(process.env.EXOMEM_HEALTH_EMAIL_OVERDUE_SECONDS ?? 300);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("INVALID_HEALTH_EMAIL_OVERDUE");
  return value;
}

export async function functionalHealthResponse(component: HealthComponent): Promise<Response> {
  let ok = false;
  try {
    const freshness = healthFreshnessSeconds(component) * 1000;
    const proof = await readHealthProof(component);
    const now = Date.now();
    ok = Boolean(
      proof?.success &&
      proof.startedAt.getTime() <= now &&
      proof.checkedAt.getTime() <= now &&
      now - proof.checkedAt.getTime() < freshness
    );
  } catch {
    /* Missing configuration or unreadable evidence cannot certify an operation. */
  }
  return healthResponse(ok);
}

function healthResponse(ok: boolean, since?: Date): Response {
  return Response.json(
    { ok, ...(since ? { since: since.toISOString() } : {}) },
    {
      status: ok ? 200 : 503,
      headers: { "cache-control": "no-store, max-age=0" },
    }
  );
}

/** Whether an alarm is active, for a watcher outside the cluster, and since when the newest one is.
 *
 * A later `since` than before is a new alarm. An answer without `since` means that the alarms could not be read, or that
 * the receiver refuses every cluster alarm because its token digest is missing or malformed.
 */
export async function alarmHealthResponse(): Promise<Response> {
  try {
    if (!/^[0-9a-f]{64}$/.test(process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256 ?? "")) {
      throw new Error("ALARM_RECEIVER_OFF");
    }
    const since = await newestActiveAlarm();
    return since ? healthResponse(false, since) : healthResponse(true);
  } catch {
    return healthResponse(false);
  }
}

export async function runFunctionalHealthCheck(
  component: HealthComponent,
  operation: () => Promise<boolean>
): Promise<boolean> {
  const startedAt = new Date();
  const runId = randomUUID();
  let success = false;
  try {
    success = await operation();
  } catch {
    /* Store one final failed result for this attempt. */
  }
  try {
    await saveHealthProof({ component, runId, startedAt, checkedAt: new Date(), success });
    return success;
  } catch {
    return false;
  }
}

export function runControlHealthCheck(): Promise<boolean> {
  return runFunctionalHealthCheck("control", proveControlRoundTrip);
}
