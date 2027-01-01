"use client";

import { Button, ButtonLink } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { HOME_TENANT_LOCK_ANCHOR, HOME_YOUR_DATA_ANCHOR } from "@/lib/exomem/home-anchors";
import { productHref } from "@/lib/exomem/product-href";
import { tenantLockWaitOperationWords } from "@/lib/exomem/tenant-lock-notice-copy";
import { breakCopy, consentCopy } from "../_journey/copy";
import { lockCopy } from "../_lock/copy";
import type { LockNotice, LockWait } from "./home-api";
import type { HomeFacts } from "./home-facts";
import { dayMonthTime } from "./home-format";
import { HomeLink, homePageHref } from "./home-frame";
import { TenantLockNoticeRows } from "./home-lock-notices";
import { useHome } from "./home-provider";
import styles from "./home.module.css";

export const BILLING_FAILED = "Billing didn’t open. Try again in a minute.";

const BANNER_LABEL = {
  fix_billing: consentCopy.readOnly.fixBilling,
  resubscribe: breakCopy.ended.resubscribe,
  resume: breakCopy.paused.resume,
};

/** What the page itself could not do, such as signing out. */
export function PageMessage() {
  const { pageMessage } = useHome();
  return pageMessage ? (
    <div role="alert">
      <Notice layout="row">{pageMessage}</Notice>
    </div>
  ) : null;
}

/**
 * On every page: its numbers are old while Evermatter cannot be reached. Overview says so in its
 * title, so there the notice says only what comes next.
 */
function LostNotice({ since }: { since?: string | null }) {
  const { lostAt, now, refreshStatus, statusRetryAt } = useHome();
  if (lostAt === null) return null;
  return (
    <Notice
      layout="row"
      attention
      action={
        <Button size="row" onClick={() => void refreshStatus()}>
          Try now
        </Button>
      }
    >
      {since !== undefined && `Can’t reach Evermatter. ${since ? `As of ${since}. ` : ""}`}
      {statusRetryAt
        ? `Trying again in ${Math.max(0, Math.ceil((statusRetryAt - now) / 1000))}\u00a0s`
        : "Trying again"}
    </Notice>
  );
}

/** The notices of the pages behind the first one. */
export function PageNotices({ facts }: { facts: HomeFacts }) {
  const { factors } = useHome();
  return (
    <div className={`${styles.notices} ${styles.pageNotices}`}>
      <PageMessage />
      <LostNotice since={facts.lostTime} />
      {factors.reset}
    </div>
  );
}

function StateNotices({ facts }: { facts: HomeFacts }) {
  const { account, copyReference, openStorage, referenceCopied, refreshStatus, statusPageUrl } =
    useHome();
  return facts.notices.map((notice) => (
    <Notice
      key={notice.key}
      layout="row"
      attention={notice.attention}
      action={
        notice.actions.length ? (
          <div className={styles.noticeActions}>
            {notice.actions.map((action) =>
              action === "check_again" ? (
                <Button key={action} size="row" onClick={() => void refreshStatus()}>
                  Check again
                </Button>
              ) : action === "copy_reference" && account ? (
                <Button
                  key={action}
                  size="row"
                  onClick={() => copyReference(account.supportReference)}
                  aria-live="polite"
                >
                  <span className={styles.copyLabel}>
                    <span className={styles.copyReserve} aria-hidden="true">
                      Copy reference
                    </span>
                    <span>{referenceCopied ? "Copied" : "Copy reference"}</span>
                  </span>
                </Button>
              ) : action === "status_page" ? (
                <ButtonLink
                  key={action}
                  size="row"
                  href={statusPageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {breakCopy.connectError.statusPage}
                </ButtonLink>
              ) : action === "storage" ? (
                <Button
                  key={action}
                  variant={notice.attention ? "primary" : "secondary"}
                  size="row"
                  onClick={openStorage}
                >
                  Add storage
                </Button>
              ) : action === "support" ? (
                <ButtonLink key={action} size="row" href={productHref("/exomem/support")}>
                  Contact support
                </ButtonLink>
              ) : null
            )}
          </div>
        ) : undefined
      }
    >
      {notice.text}
    </Notice>
  ));
}

function BillingNotice({ facts }: { facts: HomeFacts }) {
  const { billingBusy, failedBillingControl, onBilling } = useHome();
  const { banner } = facts;
  if (!banner) return null;
  const { action, exports: offersExport } = banner;
  return (
    <div>
      <Notice
        layout="row"
        attention={action === "fix_billing"}
        action={
          action || offersExport ? (
            <div className={styles.noticeActions}>
              {action && (
                <Button
                  variant="primary"
                  size="row"
                  working={billingBusy}
                  onClick={() =>
                    void onBilling(action === "resubscribe" ? "checkout" : "portal", "banner")
                  }
                >
                  {BANNER_LABEL[action]}
                </Button>
              )}
              {offersExport && (
                // To the export's own row: it says how far an export is, and hands over a ready one.
                <ButtonLink size="row" href={homePageHref("settings", HOME_YOUR_DATA_ANCHOR)}>
                  Export
                </ButtonLink>
              )}
            </div>
          ) : undefined
        }
      >
        {banner.text}
      </Notice>
      {action && (
        <div className={styles.billingStatus} role="alert">
          {failedBillingControl === "banner" ? BILLING_FAILED : null}
        </div>
      )}
    </div>
  );
}

/** A request that can open the locked memory without a secret. It stays as long as the request does. */
function LockWaitNotice({ wait: { operation, state, dueAt, closesAt } }: { wait: LockWait }) {
  return (
    <Notice
      layout="row"
      attention
      action={
        <ButtonLink size="row" href={homePageHref("settings", HOME_TENANT_LOCK_ANCHOR)}>
          {lockCopy.seeRequest}
        </ButtonLink>
      }
    >
      {lockCopy.waitNotice[state](
        tenantLockWaitOperationWords(operation),
        dayMonthTime(state === "waiting" ? dueAt : closesAt)
      )}
    </Notice>
  );
}

const tellsOfWait = ({ change }: LockNotice) => change === "wait_started" || change === "wait_due";

/** Everything that is true now and that the owner should see before anything else. */
export function OverviewNotices({ facts }: { facts: HomeFacts }) {
  const { factors, lockNoticeDismissed, showApp, status } = useHome();
  const { signedOut } = facts;
  const lockWait = status?.lockWait ?? null;
  // A request that still stands has its own notice, which nobody can dismiss.
  const lockNotices = (status?.lockNotices ?? []).filter(
    (notice) => !(lockWait && tellsOfWait(notice))
  );
  return (
    <div className={styles.notices}>
      <PageMessage />
      <LostNotice />
      <BillingNotice facts={facts} />
      <StateNotices facts={facts} />
      {signedOut && (
        <Notice
          layout="row"
          attention
          action={
            <HomeLink to="apps" className={styles.noticeLink} onClick={() => showApp(signedOut.id)}>
              Connect again
            </HomeLink>
          }
        >
          {signedOut.displayName} is signed out
        </Notice>
      )}
      {lockWait && <LockWaitNotice wait={lockWait} />}
      {lockNotices.length > 0 && (
        // A change of the lock that someone else made must not wait for a visit to Settings.
        <section className={styles.lockNotices} aria-label="Tenant lock">
          <TenantLockNoticeRows notices={lockNotices} onDismissed={lockNoticeDismissed} />
        </section>
      )}
      {factors.recommendation}
    </div>
  );
}
