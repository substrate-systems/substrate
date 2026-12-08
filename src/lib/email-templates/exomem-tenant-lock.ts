/** The tenant-lock notices: one email when the lock turns on, a wrap changes or password unlock pauses. */

import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import {
  renderExomemEmail,
  type ExomemEmailScheme,
  type RenderedExomemEmail,
} from "./exomem-email";
import { emailDateTime, type EmailTimeZone } from "./exomem-email-time";

export type TenantLockNoticeChange =
  | "lock_enabled"
  | "password_paused"
  | "wrap_added"
  | "wrap_removed";

const COPY: Record<TenantLockNoticeChange, { subject: string; sentence: string }> = {
  lock_enabled: {
    subject: "Your Evermatter lock is on",
    sentence: "Your Evermatter cell is now locked so only your saved secrets can open it.",
  },
  password_paused: {
    subject: "Password unlock is paused",
    sentence:
      "After too many wrong password checks, password unlock is paused for 24 hours. Your passkeys and recovery code still unlock your Evermatter.",
  },
  wrap_added: {
    subject: "An unlock method was added",
    sentence: "A new way to unlock your Evermatter was saved.",
  },
  wrap_removed: {
    subject: "An unlock method was removed",
    sentence: "A way to unlock your Evermatter was removed.",
  },
};

export function isTenantLockNoticeChange(value: unknown): value is TenantLockNoticeChange {
  return typeof value === "string" && Object.hasOwn(COPY, value);
}

export function renderExomemTenantLockNoticeEmail(input: {
  change: TenantLockNoticeChange;
  occurredAt: Date;
  retryAt?: Date | null;
  homeUrl: string;
  timeZone: EmailTimeZone;
  scheme?: ExomemEmailScheme | null;
  themeChoice?: ExomemThemeChoice | null;
}): RenderedExomemEmail {
  const copy = COPY[input.change];
  return renderExomemEmail({
    base: input.scheme ?? null,
    themeChoice: input.themeChoice,
    subject: copy.subject,
    preheader: copy.sentence,
    band: "live",
    headline: copy.subject,
    body: [
      copy.sentence,
      `When: ${emailDateTime(input.occurredAt, input.timeZone)}.`,
      ...(input.retryAt
        ? [
            `Password unlock can be tried again after ${emailDateTime(input.retryAt, input.timeZone)}.`,
          ]
        : []),
      "If this wasn’t you, sign in on Home now, check your unlock methods, and replace your recovery code.",
    ],
    action: { label: "Open Home", url: input.homeUrl },
    smallPrint: "We send this for important changes to your Evermatter lock.",
  });
}
