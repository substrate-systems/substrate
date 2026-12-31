"use client";

import { Button, ButtonLink } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { productHref } from "@/lib/exomem/product-href";
import { breakCopy, consentCopy } from "../_journey/copy";
import type { HomeFacts } from "./home-facts";
import { HomeLink } from "./home-frame";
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
  const { action } = banner;
  return (
    <div>
      <Notice
        layout="row"
        attention={action === "fix_billing"}
        action={
          action ? (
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

/** Everything that is true now and that the owner should see before anything else. */
export function OverviewNotices({ facts }: { facts: HomeFacts }) {
  const { factors, lockNoticeDismissed, showApp, status } = useHome();
  const { signedOut } = facts;
  const lockNotices = status?.lockNotices ?? [];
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
