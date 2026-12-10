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

/** `dateLine` renders the notice's one stored date (`retryAt`) as that change means it. */
const COPY: Record<
  TenantLockNoticeChange,
  { subject: string; sentence: string; dateLine?: (date: string) => string }
> = {
  lock_enabled: {
    subject: "Your Evermatter lock is on",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.lock_enabled,
  },
  password_paused: {
    subject: "Password unlock is paused",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.password_paused,
    dateLine: (date) => `Password unlock can be tried again after ${date}.`,
  },
  wrap_added: {
    subject: "An unlock method was added",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wrap_added,
  },
  wrap_removed: {
    subject: "An unlock method was removed",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wrap_removed,
  },
  export_started: {
    subject: "An export of your locked Evermatter started",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.export_started,
  },
  wait_started: {
    subject: "A request without an unlock secret is waiting",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wait_started,
    dateLine: (date) => `It can run after ${date} unless you cancel it.`,
  },
  wait_due: {
    subject: "A waiting request can now run",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wait_due,
    dateLine: (date) => `It can run until ${date} unless you cancel it.`,
  },
  wait_cancelled: {
    subject: "A waiting request was cancelled",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wait_cancelled,
  },
  wait_used: {
    subject: "A waiting request was used",
    sentence: TENANT_LOCK_NOTICE_SENTENCES.wait_used,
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
      ...(input.retryAt && copy.dateLine
        ? [copy.dateLine(emailDateTime(input.retryAt, input.timeZone))]
        : []),
      "If this wasn’t you, sign in on Home now, check your unlock methods, and replace your recovery code.",
    ],
    action: { label: "Open Home", url: input.homeUrl },
    smallPrint: "We send this for important changes to your Evermatter lock.",
  });
}
