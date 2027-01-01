import { createHmac, randomUUID } from "node:crypto";
import {
  activeAlarms,
  proveControlRoundTrip,
  readHealthProof,
  saveHealthProof,
  type HealthComponent,
} from "./functional-health-store";

export function healthFreshnessSeconds(component: HealthComponent): number {
  // Defaults follow the scheduler cadence; operators can tune freshness through configuration.
  const defaults = { control: 180, email: 3600, memory: 180 };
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

function healthResponse(ok: boolean, state?: string): Response {
  return Response.json(
    { ok, ...(state === undefined ? {} : { state }) },
    {
      status: ok ? 200 : 503,
      headers: { "cache-control": "no-store, max-age=0" },
    }
  );
}

/** Whether an alarm is active, for a watcher outside the cluster.
 *
 * `state` is a keyed fingerprint of the active alarms. It lets the watcher tell a new alarm from one it knows,
 * and it tells a reader without the key neither which alarms are active nor how many. An answer without `state`
 * means that the alarms could not be read.
 */
export async function alarmHealthResponse(): Promise<Response> {
  try {
    const key = process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256;
    if (!key) throw new Error("ALARM_FINGERPRINT_KEY_MISSING");
    const alarms = await activeAlarms();
    if (alarms.length === 0) return healthResponse(true);
    const state = createHmac("sha256", key)
      .update(JSON.stringify(["healthz-alarms", ...alarms]))
      .digest("hex");
    return healthResponse(false, state.slice(0, 24));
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
