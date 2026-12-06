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

const KEY = "exomem-code-step";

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
    return window.sessionStorage.getItem(KEY);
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
  } catch {
    /* Nothing to clear. */
  }
}
