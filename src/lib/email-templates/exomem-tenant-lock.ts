/** The tenant-lock notices: one email when the lock turns on, a wrap changes or password unlock pauses. */

import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import {
  isTenantLockNoticeChange,
  TENANT_LOCK_NOTICE_SENTENCES,
  type TenantLockNoticeChange,
} from "@/lib/exomem/tenant-lock-notice-copy";
import {
  renderExomemEmail,
  type ExomemEmailScheme,
  type RenderedExomemEmail,
} from "./exomem-email";
import { emailDateTime, type EmailTimeZone } from "./exomem-email-time";

export { isTenantLockNoticeChange };
export type { TenantLockNoticeChange };

const COPY: Record<TenantLockNoticeChange, { subject: string; sentence: string }> = {
  lock_enabled: {
    subject: "Your Evermatter lock is on",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.lock_enabled,
  },
  password_paused: {
    subject: "Password unlock is paused",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.password_paused,
  },
  wrap_added: {
    subject: "An unlock method was added",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wrap_added,
  },
  wrap_removed: {
    subject: "An unlock method was removed",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wrap_removed,
  },
};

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
