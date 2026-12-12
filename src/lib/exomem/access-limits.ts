// Owner sign-in is the fixed fifteen-minute authentication contract, shared by issuer, cookie and copy.
export const OWNER_SIGN_IN_TTL_MS = 15 * 60 * 1000;

// A code email that would reach the inbox with less than this left is not sent: the person could
// not type the code in time. Shared by the owner's sign-in email and the start and invitation emails.
export const CODE_EMAIL_MIN_LIFE_MS = 60 * 1000;

// The three limits that can refuse a start request. A closed set that the server names in its answer and the page words.
export const START_LIMITS = ["ip", "browser", "address"] as const;
export type StartLimit = (typeof START_LIMITS)[number];

// The sign-in code in the owner's email: six digits, tried at most this many times per emailed link. The
// try is counted before it is compared, so a burst of guesses cannot exceed it.
export const SIGN_IN_CODE_DIGITS = 6;
export const SIGN_IN_CODE_MAX_ATTEMPTS = 5;

/** The six digits in what a person typed, ignoring spaces, or null when the input is not exactly six digits. */
export function normalizeSignInCode(value: string): string | null {
  const digits = value.replace(/\s+/g, "");
  // A format check on a closed shape (ASCII digits only), not a reading of what the person meant.
  return digits.length === SIGN_IN_CODE_DIGITS && /^[0-9]+$/.test(digits) ? digits : null;
}

/** Decision 8 of `add-sign-in-passkeys`: a session's email check lives 15 minutes with five tries. */
export const SESSION_EMAIL_CHECK_TTL_MS = 15 * 60 * 1000;
export const SESSION_EMAIL_CHECK_MAX_TRIES = 5;

/**
 * Decision 5 of `add-sign-in-reset`: how long an owner-proved cancel's restart block stands —
 * long enough that a repeat thief earns only about two attempts a year, short enough that a
 * later lost-everything owner waits at most this long.
 */
export const SIGN_IN_RESET_BLOCK_MS = 180 * 24 * 60 * 60 * 1000;
