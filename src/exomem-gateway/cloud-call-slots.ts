import { GATEWAY_WAIT_MS } from "../lib/exomem/gateway-wait";

/**
 * The slots that a customer's ordinary calls share: MCP, uploads, downloads with a login, discovery
 * and import recipients (share-gateway-slots-per-customer).
 *
 * A call that finds no free slot waits for a moment instead of being refused. Calls of one app start
 * in order of arrival, and a free slot goes to the waiting customer with the fewest running calls.
 */

const DEFAULT_CALL_LIMIT = 16;
// Below 16, one customer's eight slots would be more than half of them. At 64, the gateway keeps the
// request bodies of 64 running calls, and those of the held calls and of the calls that wait after a
// hold, which `EXOMEM_CLOUD_HOLD_MAX` bounds together. Each is at most 1 MiB.
const MIN_CALL_LIMIT = 16;
const MAX_CALL_LIMIT = 64;
const MAX_CALLS_PER_APP = 4;
const MAX_CALLS_PER_TENANT = 8;
const MAX_WAITING_PER_TENANT = 8;
// A customer with no waiting call may still join a line of this length, so that a few customers with
// many calls cannot shut another one out. The line then grows by one call per such customer.
const MAX_WAITING = 32;
/**
 * The server's places for requests whose customer it does not know yet, for all customers together.
 * They also bound the login lookups: a caller who leaves keeps its place until its lookup has ended.
 * The line of waiting calls never gets longer than this.
 */
export const SERVER_PLACES = 64;
/** What a refusal by these limits tells the client to wait, in seconds. */
export const CALL_SLOT_RETRY_AFTER = "1";

/**
 * The most calls this process runs at once, from `EXOMEM_GATEWAY_MAX_INFLIGHT` (default 16). An
 * unusable value throws at start.
 */
export function cloudCallLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = env.EXOMEM_GATEWAY_MAX_INFLIGHT?.trim();
  if (!raw) return DEFAULT_CALL_LIMIT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < MIN_CALL_LIMIT || limit > MAX_CALL_LIMIT) {
    throw new Error(
      `EXOMEM_GATEWAY_MAX_INFLIGHT must be an integer from ${MIN_CALL_LIMIT} to ${MAX_CALL_LIMIT}`
    );
  }
  return limit;
}

/**
 * One request's place in the gateway server (server.ts), which bounds the requests whose customer it
 * does not know yet. The request gives it back for good when a pool counts it.
 */
export type GatewayServerSlot = { release(): void };

export type CallSlotOutcome =
  | "taken"
  /** No slot was free for as long as the call may wait, or too many calls wait already. */
  | "busy"
  /** The caller disconnected. */
  | "left";

/** The limit that a refused call met. `places`: the server's places for requests it does not know yet. */
type Refusal = "app" | "tenant" | "pool" | "tenant_waiting" | "process_waiting" | "places";

type WaitingCall = { start(): boolean; started(): void };

const inUse = { all: 0, byApp: new Map<string, number>(), byTenant: new Map<string, number>() };
// Each customer's waiting calls in order of arrival. The customer whose turn is next is first.
const waiting = new Map<string, WaitingCall[]>();
const newCounts = () => ({
  since: new Date().toISOString(),
  refused: {
    app: 0,
    tenant: 0,
    pool: 0,
    tenant_waiting: 0,
    process_waiting: 0,
    places: 0,
  } satisfies Record<Refusal, number>,
  waited: 0,
  started_after_wait: 0,
});
let counts = newCounts();

/** Refusals and waits since this process started. It names no customer, app or person. */
export function cloudCallCounts(): ReturnType<typeof newCounts> {
  return counts;
}

export function countCallRefusal(reason: Refusal): void {
  counts.refused[reason] += 1;
}

/** Test-only: clears the module-level state between tests. */
export function resetCloudCallSlotsForTests(): void {
  inUse.all = 0;
  inUse.byApp.clear();
  inUse.byTenant.clear();
  waiting.clear();
  counts = newCounts();
}

/** Lowers one key's count and forgets a key that reaches zero. */
export function releaseCount(byKey: Map<string, number>, key: string): void {
  const remaining = (byKey.get(key) ?? 1) - 1;
  if (remaining <= 0) byKey.delete(key);
  else byKey.set(key, remaining);
}

/**
 * Gives a freed slot to the waiting customer with the fewest running calls; among equals, to the one
 * whose turn is next. Called whenever a slot becomes free, so a call that still waits cannot run.
 */
function startNextCall(): void {
  const running = (tenantId: string) => inUse.byTenant.get(tenantId) ?? 0;
  // The sort keeps the order of customers with equally many.
  for (const [tenantId, calls] of [...waiting].sort(([a], [b]) => running(a) - running(b))) {
    const index = calls.findIndex((call) => call.start());
    if (index === -1) continue;
    const [call] = calls.splice(index, 1);
    // A key that is set again comes last.
    waiting.delete(tenantId);
    if (calls.length) waiting.set(tenantId, calls);
    call.started();
    return;
  }
}

/**
 * One call's slot. `take` waits for it; `release` gives it back and may run more than once. A held
 * call takes its slot again. All its waits, and the time since it arrived at `arrivedAt` until it
 * first asked for a slot, last `maxWaitMs` together at most.
 */
export function cloudCallSlot(call: {
  app: string;
  tenantId: string;
  signal: AbortSignal;
  arrivedAt: number;
  server?: GatewayServerSlot;
  maxWaitMs?: number;
}) {
  const { app, tenantId, signal, server } = call;
  let held = false;
  let waited = false;
  let waitLeftMs = call.maxWaitMs ?? GATEWAY_WAIT_MS;
  const spendWait = (since: number) => {
    waitLeftMs = Math.max(0, waitLeftMs - Math.max(0, Date.now() - since));
  };
  spendWait(call.arrivedAt);

  const limitMet = (): Refusal | null => {
    if ((inUse.byApp.get(app) ?? 0) >= MAX_CALLS_PER_APP) return "app";
    if ((inUse.byTenant.get(tenantId) ?? 0) >= MAX_CALLS_PER_TENANT) return "tenant";
    return inUse.all >= cloudCallLimit() ? "pool" : null;
  };
  const start = (): boolean => {
    if (signal.aborted || limitMet()) return false;
    server?.release();
    held = true;
    inUse.all += 1;
    inUse.byApp.set(app, (inUse.byApp.get(app) ?? 0) + 1);
    inUse.byTenant.set(tenantId, (inUse.byTenant.get(tenantId) ?? 0) + 1);
    return true;
  };
  const release = (): void => {
    if (!held) return;
    held = false;
    inUse.all -= 1;
    releaseCount(inUse.byApp, app);
    releaseCount(inUse.byTenant, tenantId);
    startNextCall();
  };
  /** Waits in line until the call starts, its time ends or its caller leaves. */
  const wait = async (): Promise<CallSlotOutcome> => {
    const calls = waiting.get(tenantId) ?? [];
    const allWaiting = [...waiting.values()].reduce((sum, { length }) => sum + length, 0);
    const lineIsFull = allWaiting >= (calls.length ? MAX_WAITING : SERVER_PLACES);
    if (lineIsFull || calls.length >= MAX_WAITING_PER_TENANT) {
      countCallRefusal(lineIsFull ? "process_waiting" : "tenant_waiting");
      return "busy";
    }
    server?.release();
    const waitingCall: WaitingCall = { start, started: () => undefined };
    calls.push(waitingCall);
    waiting.set(tenantId, calls);
    const stopWaiting = () => {
      calls.splice(calls.indexOf(waitingCall), 1);
      if (!calls.length) waiting.delete(tenantId);
    };
    counts.waited += 1;
    const since = Date.now();
    return new Promise((resolve) => {
      // Each way out ends the other two in the same step, so that no call both starts and is refused.
      const end = (outcome: CallSlotOutcome) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        spendWait(since);
        resolve(outcome);
      };
      const onAbort = () => {
        stopWaiting();
        end("left");
      };
      const timer = setTimeout(() => {
        stopWaiting();
        countCallRefusal(limitMet() ?? "pool");
        end("busy");
      }, waitLeftMs);
      signal.addEventListener("abort", onAbort, { once: true });
      waitingCall.started = () => end("taken");
    });
  };

  return {
    async take(): Promise<CallSlotOutcome> {
      if (signal.aborted) return "left";
      // No waiting call could use a slot that is free now, so this call passes nobody.
      if (start()) return "taken";
      waited = true;
      const outcome = await wait();
      // The end of a drain aborts every caller in one step. Each slot that this frees goes to the next
      // waiting call, whose own caller is aborted a moment later.
      if (outcome === "taken" && signal.aborted) {
        release();
        return "left";
      }
      if (outcome === "taken") counts.started_after_wait += 1;
      return outcome;
    },
    release,
    /** Whether this call has stood in line, so that what was read before may be out of date. */
    waited: () => waited,
  };
}

export type CloudCallSlot = ReturnType<typeof cloudCallSlot>;
