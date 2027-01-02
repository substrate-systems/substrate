export type ExomemHostedErrorEnvelope = {
  success: false;
  error: {
    code: string;
    message: string;
    requestId?: string;
    retryable: boolean;
    retryAfterMs?: number;
    retryAt?: string;
    remediation?: string;
  };
};

export class ExomemHostedError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly retryAt?: string;
  readonly remediation?: string;

  constructor(params: {
    code: string;
    status: number;
    message: string;
    retryable?: boolean;
    retryAfterMs?: number;
    retryAt?: string;
    remediation?: string;
  }) {
    super(params.message);
    this.name = "ExomemHostedError";
    this.code = params.code;
    this.status = params.status;
    this.retryable = params.retryable ?? false;
    this.retryAfterMs = params.retryAfterMs;
    this.retryAt = params.retryAt;
    this.remediation = params.remediation;
  }

  toJSON(): ExomemHostedErrorEnvelope["error"] {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.retryAfterMs ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.retryAt ? { retryAt: this.retryAt } : {}),
      ...(this.remediation ? { remediation: this.remediation } : {}),
    };
  }
}

export const exomemErrors = {
  invalidRequest: () =>
    new ExomemHostedError({
      code: "INVALID_REQUEST",
      status: 400,
      message: "the request could not be accepted",
    }),
  invalidEmail: () =>
    new ExomemHostedError({
      code: "INVALID_EMAIL",
      status: 400,
      message: "a valid email address is required",
    }),
  invalidExpiry: () =>
    new ExomemHostedError({
      code: "INVALID_EXPIRY",
      status: 400,
      message: "the requested expiry is outside the allowed window",
    }),
  invalidEntitlementSource: () =>
    new ExomemHostedError({
      code: "INVALID_ENTITLEMENT_SOURCE",
      status: 400,
      message: "the requested access source is not supported",
    }),
  adminUnauthorized: () =>
    new ExomemHostedError({
      code: "ADMIN_UNAUTHORIZED",
      status: 401,
      message: "operator authentication failed",
    }),
  adminDisabled: () =>
    new ExomemHostedError({
      code: "ADMIN_DISABLED",
      status: 503,
      message: "operator invite access is unavailable",
      retryable: true,
    }),
  accessTokenInvalid: () =>
    new ExomemHostedError({
      code: "ACCESS_TOKEN_INVALID",
      status: 401,
      message: "the access link is invalid or unavailable",
    }),
  /**
   * An account with a passkey or an authenticator app, or pending enrolment after a recovery,
   * asked for an owner session or an email change with the emailed code alone. Only someone who
   * proved the mailbox (a right code or an invitation link) sees it. Pages show the message as is.
   */
  signInUnavailable: () =>
    new ExomemHostedError({
      code: "SIGN_IN_UNAVAILABLE",
      status: 403,
      message: "Sign-in for this account is unavailable for now.",
    }),
  sessionInvalid: () =>
    new ExomemHostedError({
      code: "EXOMEM_SESSION_INVALID",
      status: 401,
      message: "an Evermatter session is required",
    }),
  csrfRejected: () =>
    new ExomemHostedError({
      code: "CSRF_REJECTED",
      status: 403,
      message: "the browser request could not be verified",
    }),
  rateLimited: () =>
    new ExomemHostedError({
      code: "RATE_LIMITED",
      status: 429,
      message: "too many requests",
      retryable: true,
    }),
  capacityUnavailable: () =>
    new ExomemHostedError({
      code: "CAPACITY_UNAVAILABLE",
      status: 503,
      message: "hosted capacity is temporarily unavailable",
      retryable: true,
      retryAfterMs: 1000,
      remediation: "retry_later",
    }),
  emailDeliveryUnavailable: () =>
    new ExomemHostedError({
      code: "EMAIL_DELIVERY_UNAVAILABLE",
      status: 503,
      message: "access email delivery is temporarily unavailable",
      retryable: true,
    }),
  cloudConfigurationInvalid: () =>
    new ExomemHostedError({
      code: "CLOUD_CONFIGURATION_INVALID",
      status: 500,
      message: "Evermatter Cloud configuration is missing or malformed",
    }),
  controlPlaneKeyInvalid: () =>
    new ExomemHostedError({
      code: "CONTROL_PLANE_KEY_INVALID",
      status: 500,
      message: "control-plane secret configuration is invalid",
    }),
  encryptedSecretInvalid: () =>
    new ExomemHostedError({
      code: "ENCRYPTED_SECRET_INVALID",
      status: 500,
      message: "protected secret material is invalid",
    }),
  cellMappingAmbiguous: () =>
    new ExomemHostedError({
      code: "CELL_MAPPING_AMBIGUOUS",
      status: 503,
      message: "the Evermatter service mapping is unavailable",
    }),
  entitlementDenied: () =>
    new ExomemHostedError({
      code: "EXOMEM_ENTITLEMENT_DENIED",
      status: 403,
      message: "your current Evermatter access does not include this action",
    }),
  requestTooLarge: () =>
    new ExomemHostedError({
      code: "TOO_LARGE",
      status: 413,
      message: "the request is too large",
    }),
  signInFactorConfigurationInvalid: () =>
    new ExomemHostedError({
      code: "SIGN_IN_FACTOR_CONFIGURATION_INVALID",
      status: 500,
      message: "sign-in factor configuration is missing or malformed",
    }),
  /** A passkey ceremony cannot run here: no RP ID, or the page serves outside it. */
  passkeysUnavailable: () =>
    new ExomemHostedError({
      code: "PASSKEYS_UNAVAILABLE",
      status: 409,
      message: "Passkeys are unavailable here for now.",
    }),
  /** The ceremony's challenge expired: the page asks for new options and starts again. */
  ceremonyExpired: () =>
    new ExomemHostedError({
      code: "CEREMONY_EXPIRED",
      status: 409,
      message: "This request expired. Try again.",
      retryable: true,
      remediation: "request_new_options",
    }),
  /** A passkey response, an authenticator-app code or a code-key signature did not verify. */
  factorRefused: () =>
    new ExomemHostedError({
      code: "FACTOR_REFUSED",
      status: 401,
      message: "That didn't work. Try again.",
    }),
  /**
   * No active passkey of this sign-in has the credential the browser offered: unknown, removed or
   * revoked by a recovery. The page tells the browser's passkey provider to forget it.
   */
  passkeyUnknown: () =>
    new ExomemHostedError({
      code: "PASSKEY_UNKNOWN",
      status: 401,
      message:
        "This passkey no longer signs in to your Evermatter. Use another passkey or your email.",
    }),
  /** A tenant-lock passkey enrolment matches the deployment's deny list. */
  passkeyDenied: (reason: string) =>
    new ExomemHostedError({
      code: "PASSKEY_DENIED",
      status: 422,
      message: reason,
    }),
  /** The authenticator app took 100 misses in a row and accepts no code. */
  authenticatorLocked: () =>
    new ExomemHostedError({
      code: "AUTHENTICATOR_LOCKED",
      status: 423,
      message:
        "Your authenticator app is locked. Use a passkey if you have one, or recover with a recovery code.",
    }),
  /**
   * A tenant-lock ceremony met a locked authenticator app without a passing pair: one code, none,
   * or two that are not the app's current code and the code after it.
   */
  authenticatorPairRequired: () =>
    new ExomemHostedError({
      code: "AUTHENTICATOR_PAIR_REQUIRED",
      status: 423,
      message:
        "Your authenticator app is locked. Send two consecutive codes from it: the code it shows now as totpCode, and the next code it shows as nextTotpCode.",
    }),
  /** The pending second step is missing, expired or out of tries. */
  secondStepInvalid: () =>
    new ExomemHostedError({
      code: "SECOND_STEP_INVALID",
      status: 401,
      message: "This sign-in expired. Enter your email again.",
    }),
  /** A factor change on an account with a factor needs a passkey or app check within 15 minutes. */
  factorCheckRequired: () =>
    new ExomemHostedError({
      code: "FACTOR_CHECK_REQUIRED",
      status: 403,
      message: "Confirm with your passkey or authenticator app first.",
      remediation: "check_factor",
    }),
  /** Turning the tenant lock on needs a passed, unused email check of this owner session. */
  emailCheckRequired: () =>
    new ExomemHostedError({
      code: "EMAIL_CHECK_REQUIRED",
      status: 403,
      message: "Enter the code we email you first.",
      remediation: "check_email",
    }),
  /** An operation on an account without a factor needs a fresh proof of the mailbox. */
  mailboxProofRequired: () =>
    new ExomemHostedError({
      code: "MAILBOX_PROOF_REQUIRED",
      status: 403,
      message: "Enter the code we email you first.",
      remediation: "check_email",
    }),
  /** The session's own budget of factor and email-check misses is spent. */
  sessionChecksSpent: () =>
    new ExomemHostedError({
      code: "SESSION_CHECKS_SPENT",
      status: 429,
      message: "Too many tries. Sign in again to continue.",
    }),
  /** Ten active passkeys already, or an authenticator app is already active. */
  factorLimitReached: () =>
    new ExomemHostedError({
      code: "FACTOR_LIMIT_REACHED",
      status: 409,
      message: "This account already holds the most factors of this kind.",
    }),
  /** A code-key change the rules refuse: the last recovery code key while a factor exists, a
   * taken version, a second active key of a kind, or any change while the tenant lock is on. */
  codeKeyChangeRefused: () =>
    new ExomemHostedError({
      code: "CODE_KEY_CHANGE_REFUSED",
      status: 409,
      message: "This code can't be changed here.",
    }),
  /** A sign-in reset the step refuses: no factor to reset, a finish not yet due, or a spent window. */
  signInResetRefused: () =>
    new ExomemHostedError({
      code: "SIGN_IN_RESET_REFUSED",
      status: 409,
      message: "This sign-in reset can't start or finish now.",
    }),
  /** A start while a reset already waits: the waiting reset keeps its times. */
  signInResetWaiting: () =>
    new ExomemHostedError({
      code: "SIGN_IN_RESET_WAITING",
      status: 409,
      message: "A sign-in reset already waits on this account.",
    }),
  /** A start while an owner-proved cancel's restart block stands: the email change or a lift lifts it. */
  signInResetBlocked: () =>
    new ExomemHostedError({
      code: "SIGN_IN_RESET_BLOCKED",
      status: 409,
      message:
        "A sign-in reset was cancelled. Change the account email or allow a new one on Home first.",
    }),
  /**
   * A start or a finish while the account lock is on: the lock's own recovery code is the only
   * way back, and a finish under it cancels the reset instead.
   */
  signInResetLocked: () =>
    new ExomemHostedError({
      code: "SIGN_IN_RESET_LOCKED",
      status: 423,
      message: "Only the lock's own recovery code can help while the lock is on.",
    }),
  /**
   * A start or a finish while the keys side's records are not wired: the reset cannot run at
   * all yet — a deployment state, not an account state.
   */
  signInResetUnwired: () =>
    new ExomemHostedError({
      code: "SIGN_IN_RESET_UNWIRED",
      status: 503,
      message: "The sign-in reset is not wired to the keys side yet.",
    }),
  /** A keys-side call whose ceremony proof is missing, expired, used or not signed by the cell. */
  ceremonyProofRefused: () =>
    new ExomemHostedError({
      code: "CEREMONY_PROOF_REFUSED",
      status: 403,
      message: "the ceremony proof was refused",
    }),
  tenantLockPasswordPaused: (retryAt: Date) =>
    new ExomemHostedError({
      code: "TENANT_LOCK_PASSWORD_PAUSED",
      status: 429,
      message:
        "Password unlock is paused for now. Use a passkey or a recovery code, or try again later.",
      retryable: true,
      retryAt: retryAt.toISOString(),
      retryAfterMs: Math.max(0, retryAt.getTime() - Date.now()),
    }),
  tenantLockLastUnlockMethod: () =>
    new ExomemHostedError({
      code: "TENANT_LOCK_LAST_UNLOCK_METHOD",
      status: 409,
      message: "A locked cell needs at least one working unlock method.",
    }),
  tenantLockLastRecoveryWrap: () =>
    new ExomemHostedError({
      code: "TENANT_LOCK_LAST_RECOVERY_WRAP",
      status: 409,
      message: "The recovery-code wrap can be replaced but not removed.",
    }),
  tenantLockNotReady: () =>
    new ExomemHostedError({
      code: "TENANT_LOCK_NOT_READY",
      status: 409,
      message: "The lock is not ready to turn on yet.",
    }),
  /** An assistant, the CLI or another bearer asked to export a locked Evermatter. */
  tenantLockHomeRequired: () =>
    new ExomemHostedError({
      code: "TENANT_LOCK_HOME_REQUIRED",
      status: 403,
      message: "A locked Evermatter can be exported only from Home in your browser.",
    }),
  /** An access-log code was asked for with an app's token instead of the owner's browser session. */
  accessLogBrowserRequired: () =>
    new ExomemHostedError({
      code: "ACCESS_LOG_BROWSER_REQUIRED",
      status: 403,
      message: "An access-log code can be made only on the access log page in your browser.",
    }),
  /** An export or deletion of a locked cell came with neither an unlock nor a request that waited. */
  tenantLockUnlockRequired: () =>
    new ExomemHostedError({
      code: "TENANT_LOCK_UNLOCK_REQUIRED",
      status: 403,
      message: "Unlock your Evermatter in Home first, or use a request that has finished waiting.",
    }),
  /** A second wait while one is waiting or ready to use. */
  tenantLockWaitLive: () =>
    new ExomemHostedError({
      code: "TENANT_LOCK_WAIT_LIVE",
      status: 409,
      message: "A request is already waiting. Use it or cancel it in Home first.",
    }),
  /** A wait asked for while the lock is off: the operation needs no wait. */
  tenantLockWaitNotNeeded: () =>
    new ExomemHostedError({
      code: "TENANT_LOCK_WAIT_NOT_NEEDED",
      status: 409,
      message: "The lock is off, so this needs no wait.",
    }),
  recoverySessionInvalid: () =>
    new ExomemHostedError({
      code: "RECOVERY_SESSION_INVALID",
      status: 401,
      message: "This recovery expired. Sign in again.",
    }),
  /** The first factor of an account without a recovery code key is saved with a new recovery code. */
  recoveryCodeRequired: () =>
    new ExomemHostedError({
      code: "RECOVERY_CODE_REQUIRED",
      status: 409,
      message: "Save your recovery code with your first passkey or authenticator app.",
      remediation: "mint_recovery_code",
    }),
  /** The account is pending enrolment after a recovery: nothing signs in until a new factor. */
  recoveryUnfinished: () =>
    new ExomemHostedError({
      code: "RECOVERY_UNFINISHED",
      status: 403,
      message: "Sign in on Home to finish recovery: add a passkey or an authenticator app first.",
    }),
  notFound: () =>
    new ExomemHostedError({
      code: "NOT_FOUND",
      status: 404,
      message: "not found",
    }),
  serviceCredentialLimit: () =>
    new ExomemHostedError({
      code: "SERVICE_CREDENTIAL_LIMIT",
      status: 409,
      message: "a principal holds at most two live credentials",
    }),
  serviceCredentialTenantIneligible: () =>
    new ExomemHostedError({
      code: "SERVICE_CREDENTIAL_TENANT_INELIGIBLE",
      status: 409,
      message: "no eligible tenant matches this selector",
    }),
  // The database failed this request's transaction to break a lock cycle (design D5). The
  // transaction rolled back whole, so sending the request again is safe.
  serviceCredentialRetry: () =>
    new ExomemHostedError({
      code: "SERVICE_CREDENTIAL_RETRY",
      status: 503,
      message: "the request met a concurrent change; send it again",
      retryable: true,
      retryAfterMs: 3000,
      remediation: "retry_later",
    }),
} as const;

export function safeErrorEnvelope(error: unknown, requestId?: string): ExomemHostedErrorEnvelope {
  const safe =
    error instanceof ExomemHostedError
      ? error
      : new ExomemHostedError({
          code: "INTERNAL_ERROR",
          status: 500,
          message: "unexpected server error",
        });
  return {
    success: false,
    error: {
      code: safe.code,
      message: safe.message,
      ...(requestId ? { requestId } : {}),
      retryable: safe.retryable,
      ...(safe.retryAfterMs ? { retryAfterMs: safe.retryAfterMs } : {}),
      ...(safe.retryAt ? { retryAt: safe.retryAt } : {}),
      ...(safe.remediation ? { remediation: safe.remediation } : {}),
    },
  };
}

export function safeErrorResponse(error: unknown, requestId?: string): Response {
  const status = error instanceof ExomemHostedError ? error.status : 500;
  return Response.json(safeErrorEnvelope(error, requestId), { status });
}

/** Deliberately a 404 rather than a 401, shared by every
 * capability-authenticated endpoint.
 *
 * The unguessable capability is the security control; this only avoids handing
 * a prober a positive confirmation for free. It is defence in depth, not the
 * boundary — see the method handlers in the route, and note that the JSON error
 * envelope still differs from the framework's own not-found page. Every
 * refused capability throws this same error, so no route's refusal is
 * distinguishable from another's. Kept here, not with the receiver, so the
 * generic error adapter does not pull the receiver's imports into every route. */
export function alertEndpointNotFound(): ExomemHostedError {
  return new ExomemHostedError({
    code: "ALERT_ENDPOINT_NOT_FOUND",
    status: 404,
    message: "not found",
  });
}
