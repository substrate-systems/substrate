"use client";

import dynamic from "next/dynamic";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { Modal } from "@/components/exomem/Modal";
import { Switch } from "@/components/exomem/Switch";
import { HOME_TENANT_LOCK_ANCHOR, HOME_YOUR_DATA_ANCHOR } from "@/lib/exomem/home-anchors";
import { cardCopy } from "../_factors/copy";
import { SIGN_IN_ANCHOR } from "../_factors/home-factors";
import { lockCopy } from "../_lock/copy";
import { PlanAndStorage, SignOutEverywhere, YourData } from "./home-account";
import { PaneSection, Section } from "./home-chrome";
import { HomeConnectedServices } from "./home-connected-services";
import { type HomeFacts, useHomeFacts } from "./home-facts";
import { PageHead } from "./home-frame";
import { ImportRow } from "./home-import";
import { setLiveView } from "./home-live-view";
import { MonthlyUpdateEmail } from "./home-monthly-update";
import { BILLING_FAILED, PageNotices } from "./home-notices";
import { useHome } from "./home-provider";
import { Row, RowButton } from "./home-rows";
import { behindHash } from "./library-name";
import pages from "./home-pages.module.css";

const TenantLockHome = dynamic(
  () => import("../_lock/lock-flow").then((module) => module.TenantLockHome),
  // Its row stands at once, so that nothing under it moves when the rest has loaded.
  { loading: () => <Row title={lockCopy.sectionTitle} /> }
);

function onHashChange(changed: () => void) {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
}

/**
 * For the row that a link names, as if it was pressed. React attaches refs in the page's order, so
 * the row has the focus before its pane opens, and the pane gives it back there.
 */
const takeFocus = (row: HTMLButtonElement | null) => row?.focus();

/** A row that opens its section in Home's pane. */
function PaneRow({
  title,
  value,
  id,
  meta,
  givesWay,
  children,
}: {
  title: string;
  value: string | null;
  /** The link target that opens it at once, and where a finished change puts the focus. */
  id?: string;
  /** The line under the pane's title. */
  meta?: string | null;
  /** A dialog that the section opened is up: one pane at a time. */
  givesWay: boolean;
  children: ReactNode;
}) {
  // A store, not a first value: the router writes the address only after it has drawn the page.
  const named = useSyncExternalStore(
    onHashChange,
    () => id !== undefined && behindHash() === id,
    () => false
  );
  const [chosen, setOpen] = useState<boolean | null>(null);
  const open = chosen ?? named;
  return (
    <>
      <RowButton
        ref={named ? takeFocus : undefined}
        title={title}
        value={value}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      />
      {open && (
        <Modal
          open={!givesWay}
          onClose={() => setOpen(false)}
          title={title}
          meta={meta ?? undefined}
          placement="side"
          keepsPlace
          id={id}
        >
          <PaneSection>
            <div className={pages.paneRows}>{children}</div>
          </PaneSection>
        </Modal>
      )}
    </>
  );
}

function Account() {
  const {
    account,
    emailChange,
    factors,
    goToSignIn,
    lockNoticeDismissed,
    lockRevision,
    monthlyUpdateSaved,
    onSignOutEverywhere,
    refreshAccount,
    refreshStatus,
    shownEmail,
    signedOut,
    signingOut,
    status,
  } = useHome();
  const staying = !signedOut && !signingOut;
  return (
    <Section title="Account">
      {emailChange?.row ?? <Row title="Email" value={shownEmail ?? "not available right now"} />}
      {factors.section && (
        <PaneRow
          title={cardCopy.title}
          value={factors.summary}
          id={SIGN_IN_ANCHOR}
          givesWay={factors.dialog !== null}
        >
          {factors.section}
        </PaneRow>
      )}
      {status?.tenantLock && (
        <TenantLockHome
          enabled={account?.kind === "owner" && staying}
          email={account?.kind === "owner" ? account.email : null}
          onSignedOut={goToSignIn}
          notices={status.lockNotices}
          onNoticeDismissed={lockNoticeDismissed}
          onNoticesStale={() => void refreshStatus()}
          revision={lockRevision}
          present={({ summary, section, inDialog }) => (
            <PaneRow
              title={lockCopy.sectionTitle}
              value={summary}
              meta={summary}
              id={HOME_TENANT_LOCK_ANCHOR}
              givesWay={inDialog}
            >
              {section}
            </PaneRow>
          )}
        />
      )}
      {staying && account?.monthlyUpdateEmail && (
        <MonthlyUpdateEmail view={account.monthlyUpdateEmail} onSaved={monthlyUpdateSaved} />
      )}
      {/* A reviewer's sessions belong to the review, not to one person's browsers. */}
      {staying && account?.kind === "owner" && (
        <SignOutEverywhere
          email={shownEmail}
          onAsk={refreshAccount}
          onSignOut={onSignOutEverywhere}
        />
      )}
    </Section>
  );
}

function Panels({ facts }: { facts: HomeFacts }) {
  const {
    accessLogOffered = false,
    account,
    billingBusy,
    channelOn,
    deletion,
    exportControls,
    failedBillingControl,
    goToSignIn,
    liveView,
    onBilling,
    openStorage,
    owner,
  } = useHome();
  useEffect(() => {
    // Home used to be one page, and links that people hold still name this part of it.
    if (behindHash() === HOME_YOUR_DATA_ANCHOR)
      document.getElementById(HOME_YOUR_DATA_ANCHOR)?.scrollIntoView();
  }, []);
  // The banner's own failure shows on Overview, where the banner is.
  const billingFailed =
    failedBillingControl === "plan" || (failedBillingControl === "banner" && !facts.banner?.action);
  return (
    <div className={pages.settings}>
      <YourData
        importControl={<ImportRow />}
        {...exportControls}
        accessLogOffered={accessLogOffered}
        deletion={account?.kind ?? null}
        onDelete={deletion.ask}
      />
      <PlanAndStorage
        plan={facts.plan}
        storage={facts.storage}
        onBilling={(kind) => void onBilling(kind, "plan")}
        billingBusy={billingBusy}
        billingMessage={billingFailed ? BILLING_FAILED : null}
        onStorage={facts.canAddStorage ? openStorage : undefined}
      />
      <Account />
      {/* The choice is one account's, so it waits until Home knows whose page this is. */}
      {account && (
        <Section title="This page">
          <Switch
            surface="panel"
            label="Live view"
            description="Saves and reads light up"
            checked={liveView}
            onChange={(on) => setLiveView(account.supportReference, on)}
          />
        </Section>
      )}
      {/* The last one: it shows only once its services have answered, and moves nothing. */}
      {channelOn && owner && (
        <HomeConnectedServices
          key={owner.csrfToken}
          csrfToken={owner.csrfToken}
          onSignedOut={goToSignIn}
        />
      )}
    </div>
  );
}

/** Home's "Settings": the owner's data, plan, account and this page. */
export default function SettingsPage() {
  const facts = useHomeFacts();
  return (
    <>
      <PageHead page="settings" />
      <PageNotices facts={facts} />
      <Panels facts={facts} />
    </>
  );
}
