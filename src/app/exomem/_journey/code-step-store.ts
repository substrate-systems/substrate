import { OWNER_SIGN_IN_TTL_MS } from "@/lib/exomem/access-limits";

/**
 * The code step of this tab, kept in sessionStorage so a reload or a return to the tab opens the
 * step again instead of the empty form. The browser's challenge cookie lasts
 * `OWNER_SIGN_IN_TTL_MS` from the send, so the step is kept exactly as long as a code can still
 * work in this browser. Every address gets the same step, so keeping it reveals nothing about the
 * address. It holds the address the person typed, which only this tab can read.
 */
export type StoredCodeStep = {
  email: string;
  sentAt: number;
  retryAt: number;
  /** The app request the step belongs to; a step from another request is not opened. */
  formNonce: string | null;
  /** Refused tries of this email's code, so the count survives a reload. */
  tries: number;
};

const KEY = "evermatter-code-step";
// The key before the rename, read only while a tab opened before it still holds a step. Its
// challenge cookie reaches the current code route through the move that precedes the code call.
const LEGACY_KEY = "exomem-code-step";

function parse(raw: string | null): StoredCodeStep | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredCodeStep>;
    if (
      typeof value.email !== "string" ||
      typeof value.sentAt !== "number" ||
      typeof value.retryAt !== "number" ||
      typeof value.tries !== "number" ||
      (value.formNonce !== null && typeof value.formNonce !== "string")
    ) {
      return null;
    }
    return value as StoredCodeStep;
  } catch {
    return null;
  }
}

function read(): string | null {
  try {
    return window.sessionStorage.getItem(KEY) ?? window.sessionStorage.getItem(LEGACY_KEY);
  } catch {
    return null;
  }
}

/**
 * The stored step as its raw text while its code can still work, else null: the snapshot for
 * `useSyncExternalStore`, which needs a value that stays equal while nothing changed.
 */
export function storedCodeStepSnapshot(): string | null {
  const raw = read();
  const step = parse(raw);
  return step && Date.now() < step.sentAt + OWNER_SIGN_IN_TTL_MS ? raw : null;
}

export function parseStoredCodeStep(raw: string | null): StoredCodeStep | null {
  return parse(raw);
}

export function saveCodeStep(step: StoredCodeStep): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(step));
    window.sessionStorage.removeItem(LEGACY_KEY);
  } catch {
    /* A blocked storage only means a reload opens the form. */
  }
}

/** Records one more refused try for the email sent at `sentAt`, when that is the stored step. */
export function saveCodeTries(sentAt: number, tries: number): void {
  const step = parse(read());
  if (step && step.sentAt === sentAt) saveCodeStep({ ...step, tries });
}

/** The refused tries stored for the email sent at `sentAt`. */
export function storedCodeTries(sentAt: number | null): number {
  const step = parse(read());
  return sentAt !== null && step?.sentAt === sentAt ? step.tries : 0;
}

export function clearCodeStep(): void {
  try {
    window.sessionStorage.removeItem(KEY);
    window.sessionStorage.removeItem(LEGACY_KEY);
  } catch {
    /* Nothing to clear. */
  }
}

const REFUSED_SENDS_KEY = "evermatter-code-refused-sends";
const LEGACY_REFUSED_SENDS_KEY = "exomem-code-refused-sends";
// The sends kept: enough to count two, and a bound on what one tab stores.
const REFUSED_SENDS_KEPT = 4;

function refusedSends(): number[] {
  try {
    const value = JSON.parse(
      window.sessionStorage.getItem(REFUSED_SENDS_KEY) ??
        window.sessionStorage.getItem(LEGACY_REFUSED_SENDS_KEY) ??
        "[]"
    ) as unknown;
    return Array.isArray(value) ? value.filter((item) => typeof item === "number") : [];
  } catch {
    return [];
  }
}

/**
 * Records that the server refused a six-digit code from the email sent at `sentAt`, and returns how
 * many of this tab's emails had a code refused. Two such emails is the page's sign that a spent
 * failure budget, which the server never names, may be what refuses the codes.
 */
export function recordRefusedSend(sentAt: number): number {
  const sends = refusedSends();
  if (!sends.includes(sentAt)) sends.push(sentAt);
  try {
    window.sessionStorage.setItem(
      REFUSED_SENDS_KEY,
      JSON.stringify(sends.slice(-REFUSED_SENDS_KEPT))
    );
    window.sessionStorage.removeItem(LEGACY_REFUSED_SENDS_KEY);
  } catch {
    /* A blocked storage only means the count starts again on reload. */
  }
  return sends.length;
}

/** How many of this tab's emails had a code refused. */
export function storedRefusedSends(): number {
  return refusedSends().length;
}

export function clearRefusedSends(): void {
  try {
    window.sessionStorage.removeItem(REFUSED_SENDS_KEY);
    window.sessionStorage.removeItem(LEGACY_REFUSED_SENDS_KEY);
  } catch {
    /* Nothing to clear. */
  }
}
