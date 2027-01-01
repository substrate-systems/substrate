/**
 * The slots that a customer's ordinary calls share: MCP, uploads, downloads with a login, discovery
 * and import recipients (share-gateway-slots-per-customer).
 *
 * A call that finds no free slot waits for a moment instead of being refused. While it waits it
 * counts neither here nor in the server (server.ts), so a waiting call never blocks one that could
 * run. Calls of one app start in order of arrival, and customers take turns.
 *
 * The server has more places than there are slots here. With as many places as slots, running calls
 * would fill the server, and it would refuse a call before that call could wait here.
 */

const DEFAULT_CALL_LIMIT = 16;
// Below 16, one customer's eight slots would be more than half of them. Above 64, the request bodies
// that the gateway reads, up to 1 MiB for each call, would take too much of its memory.
const MIN_CALL_LIMIT = 16;
const MAX_CALL_LIMIT = 64;
const MAX_CALLS_PER_APP = 4;
const MAX_CALLS_PER_TENANT = 8;
const MAX_WAITING_PER_TENANT = 8;
const MAX_WAITING = 32;
/** How long a request waits at most, in all its waits together. */
export const MAX_WAIT_MS = 3_000;
/** What a refusal by these limits tells the client to wait, in seconds. */
export const CALL_SLOT_RETRY_AFTER = "1";

/**
 * The most calls this process runs at once, from `EXOMEM_GATEWAY_MAX_INFLIGHT` (default 16). The one
 * value sizes the slots here and the server's own places. An unusable value throws at start.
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

/** The server's own places: one for each call that runs, and one for each call that may come to wait here. */
export function gatewayServerPlaces(): number {
  return cloudCallLimit() + MAX_WAITING;
}

/**
 * One request's place in the gateway server (server.ts), which counts every request it serves. The
 * request gives it back when it asks for a slot here or waits for its cell (D5), and takes one again
 * when it has its slot. Taking it always succeeds, because the slots here bound these calls: a server
 * full of new requests must not keep a call from a slot that is free.
 */
export type GatewayServerSlot = {
  release(): void;
  take(): void;
  /** How long the request has waited in the server. It counts towards the wait here. */
  waitedMs?: number;
};

export type CallSlotOutcome =
  | "taken"
  /** No slot was free for as long as the call may wait, or too many calls wait already. */
  | "busy"
  /** The caller disconnected. */
  | "left";

/** The limit that a refused call met. `queue`: too many calls waited. `server`: the server's own limits. */
type Refusal = "app" | "tenant" | "pool" | "queue" | "server";

type WaitingCall = { start(): boolean; started(): void };

const inUse = { all: 0, byApp: new Map<string, number>(), byTenant: new Map<string, number>() };
// Each customer's waiting calls in order of arrival. The customer whose turn is next is first.
const waiting = new Map<string, WaitingCall[]>();
const newCounts = () => ({
  since: new Date().toISOString(),
  refused: { app: 0, tenant: 0, pool: 0, queue: 0, server: 0 } satisfies Record<Refusal, number>,
  waited: 0,
  longest_wait_ms: 0,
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
 * Starts every waiting call that can run now. Each customer in turn starts one call and then goes to
 * the end of the line. Called whenever a slot becomes free, so a call that still waits cannot run.
 */
function startWaitingCalls(): void {
  for (const [tenantId, calls] of waiting) {
    const index = calls.findIndex((call) => call.start());
    if (index === -1) continue;
    const [call] = calls.splice(index, 1);
    // A key that is set again comes last, and this loop reaches it again.
    waiting.delete(tenantId);
    if (calls.length) waiting.set(tenantId, calls);
    call.started();
  }
}

/**
 * One call's slot. `take` waits for it, `maxWaitMs` at most in all; `release` gives it back and may
 * run more than once. `leave` also gives the server's place back, for a call that waits for its cell
 * and then takes its slot again.
 */
export function cloudCallSlot(call: {
  app: string;
  tenantId: string;
  signal: AbortSignal;
  server?: GatewayServerSlot;
  maxWaitMs?: number;
}) {
  const { app, tenantId, signal, server } = call;
  let held = false;
  let waitLeftMs = Math.max(0, (call.maxWaitMs ?? MAX_WAIT_MS) - (server?.waitedMs ?? 0));

  const limitMet = (): Refusal | null => {
    if ((inUse.byApp.get(app) ?? 0) >= MAX_CALLS_PER_APP) return "app";
    if ((inUse.byTenant.get(tenantId) ?? 0) >= MAX_CALLS_PER_TENANT) return "tenant";
    return inUse.all >= cloudCallLimit() ? "pool" : null;
  };
  const start = (): boolean => {
    if (signal.aborted || limitMet()) return false;
    server?.take();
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
    startWaitingCalls();
  };
  /** Waits in line until the call starts, its time ends or its caller leaves. */
  const wait = async (): Promise<CallSlotOutcome> => {
    const calls = waiting.get(tenantId) ?? [];
    const allWaiting = [...waiting.values()].reduce((sum, { length }) => sum + length, 0);
    if (calls.length >= MAX_WAITING_PER_TENANT || allWaiting >= MAX_WAITING) {
      countCallRefusal("queue");
      return "busy";
    }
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
        const waitedMs = Math.min(Math.max(0, Date.now() - since), waitLeftMs);
        waitLeftMs -= waitedMs;
        counts.longest_wait_ms = Math.max(counts.longest_wait_ms, waitedMs);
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
      // The customer is known now, so the next request can have this one's turn at the server.
      server?.release();
      // No waiting call could use a slot that is free now, so this call passes nobody.
      if (start()) return "taken";
      const outcome = await wait();
      // The end of a drain aborts every caller in one step. Each slot that this frees goes to the next
      // waiting call, whose own caller is aborted a moment later.
      if (outcome === "taken" && signal.aborted) {
        release();
        return "left";
      }
      return outcome;
    },
    release,
    leave(): void {
      release();
      server?.release();
    },
  };
}

export type CloudCallSlot = ReturnType<typeof cloudCallSlot>;
