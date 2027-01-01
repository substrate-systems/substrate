import { ExomemHostedError } from "./errors";

const EVENT_NAMES = new Set([
  "access.passkey.signed_in",
  "access.passkey.refused",
  "access.second_step.passed",
  "access.second_step.refused",
  "access.factor.added",
  "access.factor.removed",
  "access.factor.locked",
  "access.email_check.passed",
  "access.email_check.refused",
  "access.recovery.completed",
  "access.recovery.refused",
  "access.code_key.changed",
  "access.passkey.counter_refused",
  "access.ceremony_proof.refused",
  "access.factor_route.served",
  "access.invite.created",
  "access.invite.redeemed",
  "access.invite.delivery_failed",
  "access.magic_link.requested",
  "access.magic_link.redeemed",
  "access.magic_link.sent",
  "access.magic_link.delivery_failed",
  "access.sign_in_code.redeemed",
  "access.sign_in_code.refused",
  // The reset's states and start, as `exomem_sign_in_resets_state_check` declares them.
  "access.sign_in_reset.started",
  "access.sign_in_reset.cancelled",
  "access.sign_in_reset.expired",
  "access.sign_in_reset.finished",
  "access.email.accepted",
  "access.email.delivery_failed",
  "access.email.cancelled",
  "access.logout.succeeded",
  "access.sign_out_everywhere.succeeded",
  "access.recorded_browser.failed",
  "access.request.denied",
  "access.start.accepted",
  "access.start.admission_paced",
  "access.start.canary_checked",
  "access.start.suppressed",
  "access.start.challenge_failed",
  "access.start.challenge_unavailable",
  "access.start.challenge_exempted",
  "access.start.failed",
  "access.start.floor_overrun",
  "access.start.ran_before_response",
  "alerts.transition.accepted",
  "alerts.transition.duplicate",
  "alerts.transition.denied",
  "alerts.transition.unavailable",
  "alerts.notification.delivered",
  "alerts.notification.failed",
  "alerts.backlog.undelivered",
  "alerts.key_watcher.check",
  "whats_new_digest.select",
  "whats_new_digest.owner_turned_on",
  "exomem.cell-deletions.read",
  "exomem.cell-deletions.denied",
  "exomem.cell-deletions.failed",
  "exomem.restore-permission.signed",
  "exomem.restore-permission.refused",
  "oauth.authorize.declined",
  "oauth.authorize.kept",
  "oauth.authorize.refused",
  "oauth.authorize.admitted",
  "oauth.app_signout.notified",
]);

const ERROR_CODES = new Set([
  "ACCESS_TOKEN_INVALID",
  "ADMIN_DISABLED",
  "ADMIN_UNAUTHORIZED",
  "CELL_MAPPING_AMBIGUOUS",
  "CSRF_REJECTED",
  "EMAIL_DELIVERY_UNAVAILABLE",
  "EXOMEM_SESSION_INVALID",
  "INTERNAL_ERROR",
  "INVALID_EMAIL",
  "INVALID_ENTITLEMENT_SOURCE",
  "INVALID_EXPIRY",
  "INVALID_REQUEST",
  "INVITATION_FIELDS_INVALID",
  "FRIEND_PRICE_UNAVAILABLE",
  "RATE_LIMITED",
  "CAPACITY_UNAVAILABLE",
  "CELL_UNAVAILABLE",
  "DELETION_IN_PROGRESS",
  "EXOMEM_ENTITLEMENT_DENIED",
  "EXOMEM_DELETED",
  "EXOMEM_NOT_READY",
  "EXOMEM_PROVISIONING_FAILED",
  "EXOMEM_SUSPENDED",
  "HOSTED_ADMISSION_CLOSED",
  "TENANT_PREPARING",
  "TOO_LARGE",
  "ALERT_ENDPOINT_NOT_FOUND",
  "ALERT_PAYLOAD_INVALID",
  "ALERT_STORE_UNAVAILABLE",
  "CLAIM_UNAVAILABLE",
  "EMAIL_DELIVERY_FAILED",
  "EMAIL_REFUSED",
  "EMAIL_RENDER_FAILED",
  "EMAIL_PAYLOAD_INVALID",
  "EMAIL_EXPIRED",
  "EMAIL_CODE_DEAD",
  "EMAIL_CODE_REPLACED",
  "EMAIL_KIND_UNREGISTERED",
  "EMAIL_PRECONDITION_GONE",
  "DELIVERY_PAYLOAD_INVALID",
  "DELIVERY_CODE_DEAD",
  "NOTIFICATION_STATE_WRITE_FAILED",
  "NOTIFICATION_NOT_SCHEDULED",
  "UNKNOWN",
  "CRON_AUTH_REJECTED",
  "KEY_WATCHER_NOT_CONFIGURED",
  "KEY_WATCHER_CHECK_UNAVAILABLE",
  "WHATS_NEW_DIGEST_RUN_FAILED",
  "WHATS_NEW_RELEASES_NOT_READ",
  "WHATS_NEW_GITHUB_NOT_CONFIGURED",
  "CANARY_NOT_CONFIGURED",
  "CANARY_NOT_QUEUED",
  "CANARY_ADDRESS_HAS_ACCOUNT",
  "CANARY_ADDRESS_HAS_INVITATION",
  "CANARY_START_FAILED",
  "CANARY_TIMED_OUT",
  "CANARY_NOT_ACCEPTED",
  "CANARY_ACCEPTED_LATE",
  "CANARY_NOT_DELIVERED",
  "RESTORE_PERMISSION_REFUSED",
  "RESTORE_PERMISSION_UNAVAILABLE",
  "SIGN_IN_UNAVAILABLE",
  "SIGN_IN_FACTOR_CONFIGURATION_INVALID",
  "PASSKEYS_UNAVAILABLE",
  "CEREMONY_EXPIRED",
  "FACTOR_REFUSED",
  "PASSKEY_UNKNOWN",
  "AUTHENTICATOR_LOCKED",
  "AUTHENTICATOR_PAIR_REQUIRED",
  "SECOND_STEP_INVALID",
  "FACTOR_CHECK_REQUIRED",
  "MAILBOX_PROOF_REQUIRED",
  "SESSION_CHECKS_SPENT",
  "FACTOR_LIMIT_REACHED",
  "CODE_KEY_CHANGE_REFUSED",
  "CEREMONY_PROOF_REFUSED",
  "RECOVERY_SESSION_INVALID",
  "NOT_FOUND",
  "RECOVERY_CODE_REQUIRED",
  "RECOVERY_UNFINISHED",
]);

const OUTCOMES = new Set(["succeeded", "failed", "denied", "pending"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type OperationalEvent = {
  timestamp: string;
  event: string;
  outcome: string;
  requestId?: string;
  tenantId?: string;
  cellId?: string;
  operationId?: string;
  errorCode?: string;
  protocolVersion?: string;
  releaseVersion?: string;
  durationBucket?: string;
  byteBucket?: string;
  responseByteBucket?: string;
  countBucket?: string;
  clientHash?: string;
  cohortHash?: string;
  tenantHash?: string;
  tokenFamilyHash?: string;
  requestClass?: string;
  toolClass?: string;
  retryBucket?: string;
  /** Scheduler alert contract labels. Both are fixed names from the pinned
   * observability contract, never tenant-derived. */
  alertJob?: string;
  alertName?: string;
  /** Opaque sender-derived transition digest; carries no content. */
  transitionHash?: string;
  /** An email kind (a fixed name in code) or `magic_link`; never an address. */
  emailKind?: string;
  /** Which start-request limit refused: `ip`, `browser` or `address`. */
  limit?: string;
  /** Where a refused sign-in code stopped: a fixed stage name in code, never the code or an account. */
  stage?: string;
  /** The check that refused an authorization request: a fixed name in code, never a request value. */
  reason?: string;
  /** How an authorization request's client was registered: a fixed name in code, never its ID. */
  clientKind?: string;
  /** The platform of an operator-registered client, and the metadata host of a CIMD client: public vendor values, never an ID. */
  clientPlatform?: string;
  clientMetadataHost?: string;
  /** Whether an authorization request named a `resource`, a `scope` and `offline_access`; never the values. */
  resourcePresent?: boolean;
  scopePresent?: boolean;
  offlineAccessPresent?: boolean;
  /** Whether every place for pending authorizations was taken, so an admitted start ended another request. */
  displacedPending?: boolean;
  /** Provider send attempts made for the email, and milliseconds from due to provider acceptance. */
  attempts?: number;
  queueMs?: number;
  /** Milliseconds from provider acceptance to the provider's `delivered` event. */
  deliveryMs?: number;
};

function optionalUuid(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value : undefined;
}

function optionalBoundedLabel(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function optionalCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function optionalOpaqueHash(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}

export function buildOperationalEvent(
  input: Record<string, unknown>,
  now: () => Date = () => new Date()
): OperationalEvent {
  const event = typeof input.event === "string" ? input.event : "";
  const outcome = typeof input.outcome === "string" ? input.outcome : "";
  if (!EVENT_NAMES.has(event) || !OUTCOMES.has(outcome)) {
    throw new ExomemHostedError({
      code: "INVALID_REQUEST",
      status: 500,
      message: "operational event metadata is invalid",
    });
  }
  const errorCode =
    typeof input.errorCode === "string" && ERROR_CODES.has(input.errorCode)
      ? input.errorCode
      : undefined;
  return {
    timestamp: now().toISOString(),
    event,
    outcome,
    ...(optionalUuid(input.requestId) ? { requestId: optionalUuid(input.requestId) } : {}),
    ...(optionalUuid(input.tenantId) ? { tenantId: optionalUuid(input.tenantId) } : {}),
    ...(optionalUuid(input.cellId) ? { cellId: optionalUuid(input.cellId) } : {}),
    ...(optionalUuid(input.operationId) ? { operationId: optionalUuid(input.operationId) } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(optionalBoundedLabel(input.protocolVersion)
      ? { protocolVersion: optionalBoundedLabel(input.protocolVersion) }
      : {}),
    ...(optionalBoundedLabel(input.releaseVersion)
      ? { releaseVersion: optionalBoundedLabel(input.releaseVersion) }
      : {}),
    ...(optionalBoundedLabel(input.durationBucket)
      ? { durationBucket: optionalBoundedLabel(input.durationBucket) }
      : {}),
    ...(optionalBoundedLabel(input.byteBucket)
      ? { byteBucket: optionalBoundedLabel(input.byteBucket) }
      : {}),
    ...(optionalBoundedLabel(input.responseByteBucket)
      ? { responseByteBucket: optionalBoundedLabel(input.responseByteBucket) }
      : {}),
    ...(optionalBoundedLabel(input.countBucket)
      ? { countBucket: optionalBoundedLabel(input.countBucket) }
      : {}),
    ...(optionalOpaqueHash(input.clientHash)
      ? { clientHash: optionalOpaqueHash(input.clientHash) }
      : {}),
    ...(optionalOpaqueHash(input.cohortHash)
      ? { cohortHash: optionalOpaqueHash(input.cohortHash) }
      : {}),
    ...(optionalOpaqueHash(input.tenantHash)
      ? { tenantHash: optionalOpaqueHash(input.tenantHash) }
      : {}),
    ...(optionalOpaqueHash(input.tokenFamilyHash)
      ? { tokenFamilyHash: optionalOpaqueHash(input.tokenFamilyHash) }
      : {}),
    ...(optionalBoundedLabel(input.requestClass)
      ? { requestClass: optionalBoundedLabel(input.requestClass) }
      : {}),
    ...(optionalBoundedLabel(input.toolClass)
      ? { toolClass: optionalBoundedLabel(input.toolClass) }
      : {}),
    ...(optionalBoundedLabel(input.retryBucket)
      ? { retryBucket: optionalBoundedLabel(input.retryBucket) }
      : {}),
    ...(optionalBoundedLabel(input.alertJob)
      ? { alertJob: optionalBoundedLabel(input.alertJob) }
      : {}),
    ...(optionalBoundedLabel(input.alertName)
      ? { alertName: optionalBoundedLabel(input.alertName) }
      : {}),
    ...(optionalOpaqueHash(input.transitionHash)
      ? { transitionHash: optionalOpaqueHash(input.transitionHash) }
      : {}),
    ...(optionalBoundedLabel(input.emailKind)
      ? { emailKind: optionalBoundedLabel(input.emailKind) }
      : {}),
    ...(optionalBoundedLabel(input.limit) ? { limit: optionalBoundedLabel(input.limit) } : {}),
    ...(optionalBoundedLabel(input.stage) ? { stage: optionalBoundedLabel(input.stage) } : {}),
    ...(optionalBoundedLabel(input.reason) ? { reason: optionalBoundedLabel(input.reason) } : {}),
    ...(optionalBoundedLabel(input.clientKind)
      ? { clientKind: optionalBoundedLabel(input.clientKind) }
      : {}),
    ...(optionalBoundedLabel(input.clientPlatform)
      ? { clientPlatform: optionalBoundedLabel(input.clientPlatform) }
      : {}),
    ...(optionalBoundedLabel(input.clientMetadataHost)
      ? { clientMetadataHost: optionalBoundedLabel(input.clientMetadataHost) }
      : {}),
    ...(optionalBoolean(input.resourcePresent) !== undefined
      ? { resourcePresent: optionalBoolean(input.resourcePresent) }
      : {}),
    ...(optionalBoolean(input.scopePresent) !== undefined
      ? { scopePresent: optionalBoolean(input.scopePresent) }
      : {}),
    ...(optionalBoolean(input.offlineAccessPresent) !== undefined
      ? { offlineAccessPresent: optionalBoolean(input.offlineAccessPresent) }
      : {}),
    ...(optionalBoolean(input.displacedPending) !== undefined
      ? { displacedPending: optionalBoolean(input.displacedPending) }
      : {}),
    ...(optionalCount(input.attempts) !== undefined
      ? { attempts: optionalCount(input.attempts) }
      : {}),
    ...(optionalCount(input.queueMs) !== undefined
      ? { queueMs: optionalCount(input.queueMs) }
      : {}),
    ...(optionalCount(input.deliveryMs) !== undefined
      ? { deliveryMs: optionalCount(input.deliveryMs) }
      : {}),
  };
}

let operationalEventSink: (line: string) => void = console.info;

export function setOperationalEventSinkForTests(sink: ((line: string) => void) | null): void {
  operationalEventSink = sink ?? console.info;
}

export function emitOperationalEvent(event: OperationalEvent, sink = operationalEventSink): void {
  sink(JSON.stringify(event));
}
