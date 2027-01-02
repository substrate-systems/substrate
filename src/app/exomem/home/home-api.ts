// The routes Home reads and writes, and the shapes it accepts from them. A response
// that does not have the expected shape reads as unknown or unavailable: Home shows
// that state instead of guessing a value.
//
// The types are the server modules' own (type-only imports), so a route and Home
// cannot drift apart without the type check noticing.

import type { ExomemAccountView } from "@/lib/exomem-hosted/account-view";
import type { OwnerBillingSummary } from "@/lib/exomem-hosted/billing-account";
import type {
  CloudHomeActivityView,
  CloudHomeContext,
  CloudHomeLevel,
  CloudHomeLevelsView,
  CloudHomeWhatsNewView,
} from "@/lib/exomem-hosted/cloud-home-mcp";
import type { CloudExportSummary } from "@/lib/exomem-hosted/cloud-exports";
import type { CeremonyProof } from "@/lib/exomem/ceremony-protocol";
import {
  SoundiizSwitch,
  SourceConnectionOutcome,
  SourceConnectionView,
} from "@/lib/exomem/cloud-source-connection-contract";
import { BROWSER_CONNECT_MS } from "@/lib/exomem/gateway-wait";
import { isExomemMoney } from "@/lib/exomem/money";
import {
  isTenantLockNoticeChange,
  isTenantLockWaitOperation,
} from "@/lib/exomem/tenant-lock-notice-copy";
import type { LockAppCodes } from "@/lib/exomem-hosted/tenant-lock-totp";
import type { TenantLockHomeNotice } from "@/lib/exomem-hosted/tenant-lock-notices";
import type { TenantLockWait } from "@/lib/exomem-hosted/tenant-lock-waits";
import type {
  CloudMediaFigure,
  CloudMediaStorage,
  CloudStorageObservation,
} from "@/lib/exomem-hosted/cloud-status";
import {
  csrfCookie,
  csrfHeaders,
  getPrivateJson,
  HostedBrowserError,
} from "@/lib/exomem-hosted/hosted-browser";
import type { OwnerApp } from "@/lib/exomem-hosted/owner-apps";
import type { loadExomemEmailChange } from "@/lib/exomem-hosted/email-change";
import type { loadPaddleReceiptContact } from "@/lib/exomem-hosted/paddle-receipt-contact";
import { postPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import {
  OAUTH_CLIENT_CONTEXTS,
  type OAuthClientContext,
} from "@/lib/exomem-hosted/oauth-client-context";
import { LOCK_REQUEST_MS } from "../_lock/lock-request";
import { type Lifecycle, parseCloudConnectorUrl, parseLifecycleResponse } from "./home-state";
import { inMemoryTurn } from "./memory-turn";
import {
  CLOUD_ENCRYPTED_EXPORT_FORMAT,
  cloudProtectedExportLink,
  type CloudProtectedExportLink,
} from "@/lib/exomem/cloud-export-contract";

export type HomeAccount = ExomemAccountView;
export type HomeBilling = OwnerBillingSummary;
export type HomeApp = OwnerApp;
export type HomeLevels = CloudHomeLevelsView;
export type HomeActivity = CloudHomeActivityView;
export type HomeWhatsNew = CloudHomeWhatsNewView;
export type HomeExport = CloudExportSummary;
export type HomeStorage = CloudStorageObservation;
export type LockNotice = TenantLockHomeNotice;
/** The request on the locked memory that waits, or can run, now. */
export type LockWait = Pick<TenantLockWait, "operation" | "state" | "dueAt" | "closesAt">;
export type LevelContext = CloudHomeContext;
export type LevelKey = CloudHomeLevel;

/** A Home feature whose release flag is off: its route answers 404. Home leaves it out. */
export const NOT_RELEASED = "not_released" as const;

/** The session ended (401): the page goes to sign-in. */
export class SignedOutError extends Error {
  constructor() {
    super("signed out");
    this.name = "SignedOutError";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isKnown(value: unknown): boolean {
  const known = record(value);
  return (
    known !== null &&
    ((known.reason === null && known.value !== null && known.value !== undefined) ||
      (known.value === null && typeof known.reason === "string"))
  );
}

async function read(path: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  try {
    return await getPrivateJson(path, signal);
  } catch (error) {
    if (error instanceof HostedBrowserError && error.status === 401) throw new SignedOutError();
    throw error;
  }
}

/** A JSON mutation that keeps the status and body of a refusal, which `postPrivateJson` drops. */
async function send(
  method: "POST" | "PUT",
  path: string,
  body: Record<string, unknown>,
  ownerCsrf?: string,
  signal?: AbortSignal
): Promise<{ status: number; body: Record<string, unknown> | null; date: string | null }> {
  const csrf = csrfCookie();
  if (ownerCsrf !== undefined && (!ownerCsrf || csrf !== ownerCsrf))
    throw new ExportAccountChangedError();
  const response = await fetch(path, {
    signal,
    method,
    headers: { "content-type": "application/json", ...csrfHeaders(csrf) },
    body: JSON.stringify(body),
    credentials: "same-origin",
    cache: "no-store",
  });
  if (response.status === 401) throw new SignedOutError();
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    signal?.throwIfAborted();
    parsed = null;
  }
  if (ownerCsrf !== undefined && csrfCookie() !== ownerCsrf) throw new ExportAccountChangedError();
  return { status: response.status, body: record(parsed), date: response.headers.get("date") };
}

/** The refusal code and retry hint in an error envelope, when it has them. */
function refusal(body: Record<string, unknown> | null): {
  code: string | null;
  retryAfterMs: number | null;
} {
  const error = record(body?.error);
  return {
    code: typeof error?.code === "string" ? error.code : null,
    retryAfterMs: typeof error?.retryAfterMs === "number" ? error.retryAfterMs : null,
  };
}

// --- Status poll: lifecycle, measured storage, the export row, the MCP address ---

export type StatusRead = {
  lifecycle: Lifecycle;
  /** The cell-state precondition; import routes still check owner authority. */
  importAvailable: boolean;
  storage: HomeStorage | null;
  /** NOT_RELEASED while the export flag is off: the poll leaves the export out. */
  exportSummary: HomeExport | typeof NOT_RELEASED | null;
  connectorUrl: string | null;
  tenantLock: boolean;
  lockNotices: LockNotice[];
  lockWait: LockWait | null;
  /** The release this account's cell runs; null when none is recorded; absent when not read. */
  runningRelease?: string | null;
};

// Only a figure that was not read is unknown: an allowance of zero is a known zero.
function parseMediaFigure(value: unknown): CloudMediaFigure | null {
  const figure = record(value);
  if (figure?.state === "unknown") return { state: "unknown" };
  if (figure?.state === "known" && typeof figure.used_bytes === "number") {
    return typeof figure.limit_bytes === "number" && figure.limit_bytes >= 0
      ? (figure as CloudMediaFigure)
      : { state: "unknown" };
  }
  return null;
}

function parseMediaStorage(value: unknown): CloudMediaStorage | null {
  const media = record(value);
  const vault = parseMediaFigure(media?.vault);
  const stored = parseMediaFigure(media?.media);
  if (!media || typeof media.observed_at !== "string" || !vault || !stored) return null;
  return { observed_at: media.observed_at, vault, media: stored };
}

export function parseStorage(value: unknown): HomeStorage | null {
  const storage = record(value);
  // A cell with a media store reports its two figures; a malformed pair is not read as one disk.
  const media = storage && "media" in storage ? parseMediaStorage(storage.media) : undefined;
  if (media === null) return null;
  const withMedia = <T extends HomeStorage>(parsed: T): T =>
    media ? { ...parsed, media } : parsed;
  if (storage?.state === "unknown") return withMedia({ state: "unknown" });
  if (
    storage?.state === "known" &&
    typeof storage.used_bytes === "number" &&
    typeof storage.filesystem_bytes === "number" &&
    storage.filesystem_bytes > 0 &&
    typeof storage.observed_at === "string"
  ) {
    return withMedia({
      state: "known",
      used_bytes: storage.used_bytes,
      filesystem_bytes: storage.filesystem_bytes,
      observed_at: storage.observed_at,
    });
  }
  return null;
}

const EXPORT_STATES = new Set(["none", "packing", "ready", "expired", "failed"]);

function parseExport(value: unknown): HomeExport | null {
  const summary = record(value);
  if (!summary || typeof summary.pauses_assistants !== "boolean") return null;
  if (typeof summary.state !== "string" || !EXPORT_STATES.has(summary.state)) return null;
  if (summary.state !== "none" && typeof summary.export_id !== "string") return null;
  if (
    summary.state === "ready" &&
    (typeof summary.expires_at !== "string" || typeof summary.ready_at !== "string")
  ) {
    return null;
  }
  if (summary.state === "failed" && typeof summary.error_code !== "string") return null;
  return summary as HomeExport;
}

function validIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function parseLockNotices(value: unknown): LockNotice[] {
  if (!Array.isArray(value)) return [];
  const notices: LockNotice[] = [];
  for (const entry of value) {
    const notice = record(entry);
    if (
      !notice ||
      typeof notice.noticeId !== "string" ||
      !isTenantLockNoticeChange(notice.change) ||
      !validIso(notice.occurredAt) ||
      (notice.retryAt !== null && !validIso(notice.retryAt))
    ) {
      continue;
    }
    notices.push({
      noticeId: notice.noticeId,
      change: notice.change,
      // An unknown operation reads as none, so the row still shows with the general sentence.
      operation: isTenantLockWaitOperation(notice.operation) ? notice.operation : null,
      occurredAt: notice.occurredAt,
      retryAt: notice.retryAt,
    });
  }
  return notices;
}

function parseLockWait(value: unknown): LockWait | null {
  const wait = record(value);
  if (
    !wait ||
    !isTenantLockWaitOperation(wait.operation) ||
    (wait.state !== "waiting" && wait.state !== "matured") ||
    !validIso(wait.dueAt) ||
    !validIso(wait.closesAt)
  )
    return null;
  const { operation, state, dueAt, closesAt } = wait;
  return { operation, state, dueAt, closesAt };
}

export async function readStatus(): Promise<StatusRead> {
  const response = await read("/api/evermatter/status", AbortSignal.timeout(LOCK_REQUEST_MS));
  const lifecycle = parseLifecycleResponse(response);
  if (!lifecycle) throw new Error("invalid status");
  return {
    lifecycle,
    importAvailable: response.importAvailable === true,
    storage: parseStorage(response.storage),
    exportSummary: "export" in response ? parseExport(response.export) : NOT_RELEASED,
    connectorUrl: parseCloudConnectorUrl(response),
    tenantLock: response.tenantLock === true,
    lockNotices: parseLockNotices(response.lockNotices),
    lockWait: parseLockWait(response.lockWait),
    runningRelease:
      typeof response.runningRelease === "string"
        ? response.runningRelease
        : response.runningRelease === null
          ? null
          : undefined,
  };
}

// --- Account: plan, dates, support reference; billing actions ---

export async function readAccount(): Promise<{
  account: HomeAccount | null;
  billing: HomeBilling | null;
  csrfToken: string;
}> {
  // A late response may describe a previous session. Its view and pre-request nonce stay paired.
  const csrfToken = csrfCookie();
  const response = await read("/api/evermatter/account");
  const account = record(response.account);
  const plan = record(account?.plan);
  const accountOk =
    account !== null &&
    (account.kind === "owner" || account.kind === "reviewer") &&
    typeof account.email === "string" &&
    typeof account.supportReference === "string" &&
    typeof account.step === "string" &&
    plan !== null &&
    isKnown(plan.name) &&
    // Whether checkout applies a friend price decides which price Home may show.
    typeof record(plan.friendPrice)?.offered === "boolean" &&
    [
      "nextPaymentAt",
      "nextPaymentAmount",
      "readOnlyUntil",
      "keptUntil",
      "endsAt",
      "endedAt",
      "reviewerEndsAt",
    ].every((key) => isKnown(account[key])) &&
    // An amount must have the server's shape: an empty or non-numeric one is unreadable.
    (record(account.nextPaymentAmount)?.value === null ||
      isExomemMoney(record(account.nextPaymentAmount)?.value));
  const billing = record(response.billing);
  const billingOk =
    billing !== null &&
    (billing.source === "complimentary" || billing.source === "paddle") &&
    typeof billing.checkoutAvailable === "boolean" &&
    typeof billing.portalAvailable === "boolean";
  return {
    account: accountOk ? (account as HomeAccount) : null,
    billing: billingOk ? (billing as HomeBilling) : null,
    csrfToken,
  };
}

export type HomeEmailChange = {
  pending: Awaited<ReturnType<typeof loadExomemEmailChange>>;
  receipts: Awaited<ReturnType<typeof loadPaddleReceiptContact>>;
};

export async function readEmailChange(): Promise<HomeEmailChange | null> {
  const response = await read("/api/evermatter/account/email-change");
  const pending = record(response.pending);
  const receipts = record(response.receipts);
  // These states are fixed by the outbox schema, not inferred from message text.
  const deliveryStates = new Set(["pending", "leased", "sent", "failed", "cancelled"]);
  // The receipt projection schema fixes these synchronization states.
  const receiptStates = new Set(["pending", "synchronized", "conflict", "failed"]);
  const delivery = record(pending?.delivery);
  const pendingOk =
    response.pending === null ||
    (pending !== null &&
      typeof pending.requestId === "string" &&
      pending.requestId.length > 0 &&
      typeof pending.proposedEmail === "string" &&
      typeof pending.expiresAt === "string" &&
      Number.isFinite(Date.parse(pending.expiresAt)) &&
      (pending.delivery === null ||
        (delivery !== null &&
          Object.values(delivery).every(
            (state) => typeof state === "string" && deliveryStates.has(state)
          ))));
  const receiptsOk =
    response.receipts === null ||
    (receipts !== null &&
      (receipts.state === null ||
        (typeof receipts.state === "string" && receiptStates.has(receipts.state))) &&
      typeof receipts.available === "boolean" &&
      (receipts.knownEmail === null || typeof receipts.knownEmail === "string") &&
      (receipts.observedAt === null ||
        (typeof receipts.observedAt === "string" &&
          Number.isFinite(Date.parse(receipts.observedAt)))) &&
      (receipts.observationSource === null || receipts.observationSource === "paddle_customer") &&
      (receipts.errorCode === null || typeof receipts.errorCode === "string"));
  return response.success === true && pendingOk && receiptsOk
    ? (response as unknown as HomeEmailChange)
    : null;
}

/** The frozen nonce prevents an old form from using a newly signed-in account's authority. */
export async function requestEmailChange(
  email: string,
  csrfToken: string
): Promise<{ requestId: string; expiresAt: string } | null> {
  const current = () => csrfToken !== "" && csrfToken === csrfCookie();
  if (!current()) return null;
  let response: Record<string, unknown>;
  try {
    response = await postPrivateJson("/api/evermatter/account/email-change", { email }, "POST", {
      csrfToken,
    });
  } catch (error) {
    if (!current()) return null;
    throw error;
  }
  if (!current()) return null;
  if (
    response.success !== true ||
    response.state !== "pending" ||
    response.delivery !== "queued" ||
    typeof response.requestId !== "string" ||
    response.requestId.length === 0 ||
    typeof response.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(response.expiresAt))
  )
    throw new Error("Email change was not queued");
  return { requestId: response.requestId, expiresAt: response.expiresAt };
}

/** The setting the server saved, including whether the invitation still applies. */
export async function saveMonthlyUpdateEmail(
  change: { enabled: boolean } | { dismissInvitation: true }
): Promise<HomeAccount["monthlyUpdateEmail"]> {
  const { status, body } = await send(
    "PUT",
    "/api/evermatter/account/monthly-update-email",
    change
  );
  if (status < 200 || status >= 300 || body?.success !== true) return null;
  const saved = record(body.monthlyUpdateEmail);
  if (typeof saved?.enabled !== "boolean" || typeof saved.invited !== "boolean") return null;
  return { enabled: saved.enabled, invited: saved.invited };
}

/** Opens Paddle checkout or the customer portal; resolves with the address to go to. */
export async function billingDestination(kind: "checkout" | "portal"): Promise<string | null> {
  const { status, body } = await send("POST", `/api/evermatter/billing/${kind}`, {});
  if (status < 200 || status >= 300 || !body) return null;
  const destination = kind === "checkout" ? body.checkoutUrl : body.portalUrl;
  return typeof destination === "string" ? destination : null;
}

// --- Connected apps ---

/**
 * The row's sign-in state, or unknown when the read gave none. A state the
 * schema does not name — an absent field as much as a new one — must never
 * render as signed in.
 */
function appSessionOf(value: unknown): HomeApp["session"] {
  const session = record(value);
  const state = session?.state;
  if (state === "signed_in" || state === "signed_out") {
    const since = session?.since;
    // A since the formatter cannot read drops to no date, never to a crash.
    return {
      state,
      since: typeof since === "string" && !Number.isNaN(Date.parse(since)) ? since : null,
    };
  }
  return { state: "unknown", since: null };
}

export async function readApps(): Promise<HomeApp[] | null> {
  const response = await read("/api/evermatter/apps");
  if (!Array.isArray(response.apps)) return null;
  const apps: HomeApp[] = [];
  for (const app of response.apps) {
    const candidate = record(app);
    if (
      candidate === null ||
      typeof candidate.id !== "string" ||
      typeof candidate.displayName !== "string" ||
      typeof candidate.connectedAt !== "string" ||
      (candidate.kind !== "web" && candidate.kind !== "local") ||
      !(OAUTH_CLIENT_CONTEXTS as readonly unknown[]).includes(candidate.context) ||
      !Array.isArray(candidate.redirectHosts)
    ) {
      continue;
    }
    apps.push({
      ...(candidate as unknown as HomeApp),
      // An older server's answer has no such list.
      redirectSchemes: Array.isArray(candidate.redirectSchemes) ? candidate.redirectSchemes : [],
      session: appSessionOf(candidate.session),
    });
  }
  return apps;
}

/** True when the app is disconnected now or was already; false when the server refused. */
export async function disconnectApp(id: string): Promise<"disconnected" | "gone" | "failed"> {
  const { status } = await send(
    "POST",
    `/api/evermatter/apps/${encodeURIComponent(id)}/disconnect`,
    {}
  );
  if (status === 200) return "disconnected";
  if (status === 404) return "gone";
  return "failed";
}

/** The stored context the app's calls run in; "gone" when the app is not the owner's. */
export async function setAppContext(
  id: string,
  context: OAuthClientContext
): Promise<"updated" | "gone" | "failed"> {
  const { status } = await send("POST", `/api/evermatter/apps/${encodeURIComponent(id)}/context`, {
    context,
  });
  if (status === 200) return "updated";
  if (status === 404) return "gone";
  return "failed";
}

// --- The Home channel: levels and live activity, through the owner's cell ---

const SOURCE_CONNECTION_PATH = "/api/evermatter/cloud/home/source-connection";
const UNREACHABLE = { state: "unavailable", reason: "CELL_UNREACHABLE" } as const;

function parseLevels(value: unknown): HomeLevels | null {
  const view = record(value);
  if (view?.state === "unavailable" && typeof view.reason === "string") return view as HomeLevels;
  const levels = record(view?.levels);
  if (
    view?.state === "live" &&
    typeof view.revision === "string" &&
    typeof view.writable === "boolean" &&
    record(levels?.coding) !== null &&
    record(levels?.conversation) !== null
  ) {
    return view as HomeLevels;
  }
  return null;
}

async function readChannel<T>(
  path: string,
  parse: (value: unknown) => T | null,
  deadline?: AbortSignal
): Promise<T | typeof UNREACHABLE | typeof NOT_RELEASED> {
  try {
    return parse(await read(path, deadline)) ?? UNREACHABLE;
  } catch (error) {
    if (error instanceof SignedOutError) throw error;
    if (error instanceof HostedBrowserError && error.status === 404) return NOT_RELEASED;
    return UNREACHABLE;
  }
}

export function readLevels(): Promise<HomeLevels | typeof NOT_RELEASED> {
  return inMemoryTurn(
    (deadline) => readChannel("/api/evermatter/cloud/home/levels", parseLevels, deadline),
    { behind: true }
  );
}

export type LevelWrite =
  | { kind: "written"; view: HomeLevels }
  | { kind: "refused"; code: string; view: HomeLevels | null }
  | { kind: "failed"; view: HomeLevels | null };

export async function writeLevel(
  context: LevelContext,
  level: LevelKey,
  expectedRevision: string
): Promise<LevelWrite> {
  const { status, body } = await send("PUT", "/api/evermatter/cloud/home/levels", {
    context,
    level,
    expected_revision: expectedRevision,
  });
  if (status === 200) {
    const view = parseLevels(body);
    return view ? { kind: "written", view } : { kind: "failed", view: null };
  }
  if (status === 409) {
    return {
      kind: "refused",
      code: refusal(body).code ?? "PREFERENCE_CONFLICT",
      view: parseLevels(body?.current),
    };
  }
  // 503 carries the unavailable view.
  return { kind: "failed", view: parseLevels(body) };
}

function parseActivity(value: unknown): HomeActivity | null {
  const view = record(value);
  if (view?.state === "unavailable" && typeof view.reason === "string") {
    return view as HomeActivity;
  }
  if (
    view?.state === "live" &&
    typeof view.since === "string" &&
    typeof view.as_of === "string" &&
    (view.note_count === null || typeof view.note_count === "number") &&
    Array.isArray(view.events)
  ) {
    return view as HomeActivity;
  }
  return null;
}

export function readActivity(): Promise<HomeActivity | typeof NOT_RELEASED> {
  return inMemoryTurn(
    (deadline) => readChannel("/api/evermatter/cloud/home/live", parseActivity, deadline),
    { behind: true }
  );
}

function parseWhatsNew(value: unknown): HomeWhatsNew | null {
  const view = record(value);
  if (view?.state === "unavailable" && typeof view.reason === "string") {
    return view as HomeWhatsNew;
  }
  if (
    view?.state === "live" &&
    typeof view.version === "string" &&
    Array.isArray(view.releases) &&
    view.releases.every((release) => {
      const entry = record(release);
      return (
        entry !== null &&
        typeof entry.version === "string" &&
        typeof entry.released_on === "string" &&
        Array.isArray(entry.notes) &&
        entry.notes.every((note) => {
          const item = record(note);
          return (
            item !== null &&
            typeof item.text === "string" &&
            (item.title === null || typeof item.title === "string")
          );
        })
      );
    })
  ) {
    return view as HomeWhatsNew;
  }
  return null;
}

/** Read once when Home loads: the releases do not change while the page is open. */
export function readWhatsNew(): Promise<HomeWhatsNew | typeof NOT_RELEASED> {
  return inMemoryTurn(
    (deadline) => readChannel("/api/evermatter/cloud/home/whats-new", parseWhatsNew, deadline),
    { behind: true }
  );
}

/** Records "Got it" at the version Home showed; false when the server did not take it. */
export async function dismissWhatsNew(version: string): Promise<boolean> {
  const { status } = await send("POST", "/api/evermatter/cloud/home/whats-new", { version });
  return status === 200;
}

// --- Listening history: the ListenBrainz connection ---

export function readSourceConnection(): Promise<
  SourceConnectionView | typeof UNREACHABLE | typeof NOT_RELEASED
> {
  return readChannel(
    SOURCE_CONNECTION_PATH,
    (value) => SourceConnectionView.safeParse(value).data ?? null
  );
}

export type SourceConnectionChange =
  | { action: "connect"; token: string; confirm?: string }
  | { action: "start" }
  | { action: "disconnect" };

/** One change of the connection. "failed" is every answer that does not say what happened. */
export async function changeSourceConnection(
  change: SourceConnectionChange,
  ownerCsrf: string
): Promise<SourceConnectionOutcome | { state: "rate_limited" } | { state: "failed" }> {
  const { status, body } = await send(
    "POST",
    SOURCE_CONNECTION_PATH,
    change,
    ownerCsrf,
    // Outlasts the route's own limit, so its answer arrives first.
    AbortSignal.timeout(BROWSER_CONNECT_MS)
  );
  if (status === 429) return { state: "rate_limited" };
  const outcome = SourceConnectionOutcome.safeParse(body);
  return status === 200 && outcome.success ? outcome.data : { state: "failed" };
}

// --- Sending playlists to Soundiiz ---

const SOUNDIIZ_PATH = "/api/evermatter/cloud/home/soundiiz";

export function readSoundiiz(): Promise<SoundiizSwitch | typeof UNREACHABLE | typeof NOT_RELEASED> {
  return readChannel(SOUNDIIZ_PATH, (value) => SoundiizSwitch.safeParse(value).data ?? null);
}

/** Turns it on or off; null is every answer that does not confirm a state, a lost one too. */
export async function changeSoundiiz(
  on: boolean,
  ownerCsrf: string
): Promise<SoundiizSwitch | null> {
  try {
    const { status, body } = await send(
      "POST",
      SOUNDIIZ_PATH,
      { on },
      ownerCsrf,
      // Outlasts the route's own limit, so its answer arrives first.
      AbortSignal.timeout(20_000)
    );
    return status === 200 ? (SoundiizSwitch.safeParse(body).data ?? null) : null;
  } catch (error) {
    if (error instanceof SignedOutError) throw error;
    return null;
  }
}

// --- Export ---

export class ExportAccountChangedError extends Error {}

export type ExportStart =
  | { kind: "started"; summary: HomeExport }
  | { kind: "refused"; code: string; retryAfterMs: number | null };

export type ExportProtection = { recipient: string; supersedes_export_id?: string };

export async function startExport(
  exportId: string,
  protection?: ExportProtection,
  ownerCsrf?: string,
  // A locked cell's unlock proof and app code; absent to use a request that has waited.
  lock?: { proof: CeremonyProof } & LockAppCodes
): Promise<ExportStart> {
  const { status, body } = await send(
    "POST",
    "/api/evermatter/cloud/exports",
    {
      export_id: exportId,
      ...(protection ? { format: CLOUD_ENCRYPTED_EXPORT_FORMAT, ...protection } : {}),
      ...lock,
    },
    ownerCsrf,
    AbortSignal.timeout(LOCK_REQUEST_MS)
  );
  if (status === 200 || status === 201) {
    const summary = parseExport(body?.export);
    if (
      summary &&
      (!protection ||
        (summary.state !== "none" &&
          summary.export_id === exportId &&
          summary.format === CLOUD_ENCRYPTED_EXPORT_FORMAT))
    )
      return { kind: "started", summary };
  }
  const { code, retryAfterMs } = refusal(body);
  return { kind: "refused", code: code ?? "REQUEST_FAILED", retryAfterMs };
}

export type ExportLink =
  | { kind: "link"; url: string }
  | { kind: "encrypted"; link: CloudProtectedExportLink }
  | { kind: "pending" }
  | { kind: "refused"; code: string };

/** Asks for a fresh, short-lived download link. Never stored: it is used at once. */
export async function requestExportLink(
  exportId: string,
  encrypted = false,
  ownerCsrf?: string
): Promise<ExportLink> {
  const { status, body } = await send(
    "POST",
    `/api/evermatter/cloud/exports/${encodeURIComponent(exportId)}/link`,
    encrypted ? { format: CLOUD_ENCRYPTED_EXPORT_FORMAT } : {},
    ownerCsrf
  );
  if (status === 200 && encrypted) {
    const parsed = cloudProtectedExportLink.safeParse(body);
    if (parsed.success && parsed.data.export_id === exportId)
      return { kind: "encrypted", link: parsed.data };
    return { kind: "refused", code: "EXPORT_LINK_INVALID" };
  }
  if (status === 200 && body?.format === undefined && typeof body?.url === "string")
    return { kind: "link", url: body.url };
  if (status === 202) return { kind: "pending" };
  return { kind: "refused", code: refusal(body).code ?? "REQUEST_FAILED" };
}

// --- Account actions ---

/**
 * Sends a fresh deletion confirmation. Resolves with the link's expiry and the
 * server's time when it answered (its Date header), so Home can say how long the
 * link works without trusting the browser's clock.
 */
export async function requestDeletion(): Promise<{
  ok: boolean;
  expiresAt: string | null;
  serverDate: string | null;
}> {
  const { status, body, date } = await send("POST", "/api/evermatter/deletion/request", {});
  return {
    ok: status >= 200 && status < 300,
    expiresAt: typeof body?.expiresAt === "string" ? body.expiresAt : null,
    serverDate: date,
  };
}

export async function signOut(): Promise<boolean> {
  try {
    const { status } = await send("POST", "/api/evermatter/access/logout", {});
    return status >= 200 && status < 300;
  } catch (error) {
    // A session that already ended is signed out.
    if (error instanceof SignedOutError) return true;
    throw error;
  }
}

/** Ends every sign-in of the account. With a session that ended already it throws, and ends none. */
export async function signOutEverywhere(): Promise<boolean> {
  const { status } = await send("POST", "/api/evermatter/access/sign-out-everywhere", {});
  return status >= 200 && status < 300;
}
