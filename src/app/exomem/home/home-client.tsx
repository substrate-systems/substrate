"use client";

import { productHref } from "@/lib/exomem/product-href";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { Button, ButtonLink } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { ImportDocuments } from "./home-import";
import { HomePasteForm } from "./home-paste";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import { HOME_YOUR_DATA_ANCHOR } from "@/lib/exomem/home-anchors";
import { usePaddlePricePreview } from "@/lib/paddle";
import { useHome } from "./home-provider";
import {
  billingDestination,
  disconnectApp,
  dismissWhatsNew,
  type HomeApp,
  requestDeletion,
  setAppContext,
  SignedOutError,
  type LevelContext,
  type LevelKey,
  writeLevel,
} from "./home-api";
import { breakCopy, consentCopy, inviteCopy } from "../_journey/copy";
import { PriceCard } from "../_journey/parts";
import { ConnectedApps } from "./home-apps";
import { PlanAndAccount, YourData } from "./home-account";
import { MonthlyUpdateEmail } from "./home-monthly-update";
import { StatusBlock } from "./home-chrome";
import { DeleteDialog, type DeleteStep } from "./home-dialogs";
import { InvolvementLevels } from "./home-levels";
import { Instructions } from "./home-instructions";
import { WhatsNewDrawer, WhatsNewLine } from "./home-whats-new";
import {
  activityFacts,
  activityUnavailableText,
  banner,
  deletionLinkMinutes,
  firstNoteLine,
  appsServed,
  isLive,
  levelRefusalText,
  lostRead,
  appContextOptions,
  appsByContext,
  levelsView,
  whatsNewView,
  liveLine,
  notices,
  planView,
  showsUsualPrice,
  statusCopy,
  storageView,
  subscribeView,
} from "./home-view";
import styles from "./home.module.css";
import { SourceOffer } from "@/components/exomem/SourceOffer";

const TenantLockHome = dynamic(() =>
  import("../_lock/lock-flow").then((module) => module.TenantLockHome)
);
const BILLING_FAILED = "Billing didn’t open. Try again in a minute.";
type BillingControl = "subscribe" | "banner" | "plan";

export default function HomeClient() {
  const {
    priceId,
    exportOffered,
    statusPageUrl,
    storageOffered = false,
    openStorage,
    accessLogOffered = false,
    account,
    accountSnapshot,
    status,
    factors,
    lockRevision,
    exportControls,
    lifecycle,
    mode,
    inHome,
    billing,
    apps,
    setApps,
    appsFailed,
    levels,
    setLevels,
    activity,
    activityAt,
    live,
    pulseApp,
    shownEmail,
    reviewer,
    whatsNew,
    setWhatsNew,
    now,
    clock,
    disconnected,
    setDisconnected,
    lastLive,
    lostAt,
    statusRetryAt,
    activityReadFailed,
    isCurrent,
    firstFullRead,
    refreshAccount,
    refreshStatus,
    emailChange,
    lockNoticeDismissed,
    paste,
    pasteSession,
    signingOut,
    signedOut,
    goToSignIn,
    pageMessage,
  } = useHome();
  const [whatsNewBusy, setWhatsNewBusy] = useState(false);
  const [whatsNewFailed, setWhatsNewFailed] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [whatsNewLeaving, setWhatsNewLeaving] = useState(false);
  const [levelPending, setLevelPending] = useState<LevelContext | null>(null);
  const [levelMessage, setLevelMessage] = useState<string | null>(null);
  const [billingBusy, setBillingBusy] = useState(false);
  const [billingError, setBillingError] = useState<{
    control: BillingControl;
    text: string;
  } | null>(null);
  const [deleteStep, setDeleteStep] = useState<DeleteStep | null>(null);
  const [deleteMinutes, setDeleteMinutes] = useState<number | null>(null);
  const [referenceCopied, setReferenceCopied] = useState(false);
  const friendOffer = account?.plan.friendPrice ?? null;
  // Paddle is asked for the usual price only while Home asks an owner without a friend
  // offer to subscribe.
  const price = usePaddlePricePreview(
    mode.kind === "subscribe" && showsUsualPrice(friendOffer) ? priceId : null
  );
  // A link to "Your data" arrives before Home draws that section, so the browser finds no target
  // at load. Apps, levels, activity and the notes then push the section down, so scroll there
  // once, after their first read, and never again.
  const anchorHandled = useRef(false);
  useEffect(() => {
    if (!inHome || !firstFullRead || anchorHandled.current) return;
    anchorHandled.current = true;
    if (window.location.hash === `#${HOME_YOUR_DATA_ANCHOR}`) {
      document.getElementById(HOME_YOUR_DATA_ANCHOR)?.scrollIntoView();
    }
  }, [inHome, firstFullRead]);

  async function onBilling(kind: "portal" | "checkout", control: BillingControl) {
    if (kind === "checkout") {
      window.location.assign(appPagePathHere("/exomem/setup"));
      return;
    }
    setBillingBusy(true);
    try {
      const destination = await billingDestination(kind);
      if (!isCurrent()) return;
      if (destination) {
        window.location.assign(destination);
        return;
      }
      setBillingError({ control, text: BILLING_FAILED });
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else setBillingError({ control, text: BILLING_FAILED });
    } finally {
      if (isCurrent()) setBillingBusy(false);
    }
  }

  async function onDisconnect(app: HomeApp): Promise<boolean> {
    try {
      const result = await disconnectApp(app.id);
      if (result === "failed") return false;
      setDisconnected((current) => new Set(current).add(app.id));
      return true;
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      return false;
    }
  }

  async function onContext(app: HomeApp, context: HomeApp["context"]): Promise<boolean> {
    try {
      const result = await setAppContext(app.id, context);
      if (result !== "updated") return false;
      setApps(
        (current) =>
          current?.map((entry) => (entry.id === app.id ? { ...entry, context } : entry)) ?? current
      );
      return true;
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      return false;
    }
  }

  async function onWhatsNewDismiss(version: string) {
    setWhatsNewBusy(true);
    setWhatsNewFailed(false);
    try {
      if (await dismissWhatsNew(version)) {
        // The drawer closes first and the line leaves once it has: the Collapse's
        // --dur-swap (450 ms), or at once when the owner asked for reduced motion. Until
        // then the line offers nothing to press.
        setWhatsNewLeaving(true);
        setWhatsNewOpen(false);
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        window.setTimeout(
          () => {
            if (!isCurrent()) return;
            setWhatsNew({ state: "live", version, releases: [] });
            setWhatsNewLeaving(false);
          },
          reduced ? 0 : 450
        );
      } else setWhatsNewFailed(true);
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else setWhatsNewFailed(true);
    } finally {
      if (isCurrent()) setWhatsNewBusy(false);
    }
  }

  async function onLevel(context: LevelContext, level: LevelKey, revision: string) {
    setLevelPending(context);
    setLevelMessage(null);
    try {
      const result = await writeLevel(context, level, revision);
      if (result.view) setLevels(result.view);
      if (result.kind === "refused") setLevelMessage(levelRefusalText(result.code));
      if (result.kind === "failed") setLevelMessage(levelRefusalText("FAILED"));
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else setLevelMessage(levelRefusalText("FAILED"));
    } finally {
      if (isCurrent()) setLevelPending(null);
    }
  }

  async function onSendDeletion() {
    setDeleteStep("sending");
    // An answer moves the dialog on only while it still waits; a closed dialog stays closed.
    const settle = (step: DeleteStep) =>
      setDeleteStep((current) => (current === "sending" ? step : current));
    try {
      const result = await requestDeletion();
      if (!result.ok) {
        settle("failed");
        return;
      }
      setDeleteMinutes(deletionLinkMinutes(result.expiresAt, result.serverDate));
      settle("sent");
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else settle("failed");
    }
  }

  function copyReference(reference: string) {
    navigator.clipboard?.writeText(reference).then(
      () => {
        setReferenceCopied(true);
        window.setTimeout(() => isCurrent() && setReferenceCopied(false), 1800);
      },
      () => undefined
    );
  }

  // --- Render ---

  const dialogs = (
    <DeleteDialog
      step={deleteStep}
      linkMinutes={deleteMinutes}
      exportOffered={exportOffered}
      accessLogOffered={accessLogOffered}
      onSend={() => void onSendDeletion()}
      onClose={() => setDeleteStep(null)}
    />
  );
  const message = pageMessage && (
    <div role="alert">
      <Notice layout="row">{pageMessage}</Notice>
    </div>
  );

  if (mode.kind !== "home") {
    const copy = NOT_HOME_COPY[mode.kind];
    const subscribe = mode.kind === "subscribe" ? subscribeView(friendOffer, price) : null;
    const reference = account?.supportReference ?? lifecycle.requestId ?? null;
    return (
      <>
        <div className={styles.column} aria-busy={mode.kind === "loading" || undefined}>
          <StatusBlock
            live={false}
            headline={copy.headline}
            statusLine={subscribe ? subscribe.line : copy.line}
            liveLine={null}
          />
          {subscribe?.friendCard ? <PriceCard {...subscribe.friendCard} /> : null}
          {message}
          {mode.kind === "preparing" && !signingOut && pasteSession && paste.hasDraft && (
            <HomePasteForm paste={paste} />
          )}
          {mode.kind === "subscribe" && (
            <div>
              <Button
                variant="primary"
                size="page"
                working={billingBusy}
                onClick={() => void onBilling("checkout", "subscribe")}
              >
                Subscribe
              </Button>
              <div className={styles.billingStatus} role="alert">
                {billingError?.control === "subscribe" ? billingError.text : null}
              </div>
            </div>
          )}
          {(mode.kind === "preparing" || mode.kind === "deleting") && reference && (
            <span className={styles.measured}>Support reference: {reference}</span>
          )}
          {mode.kind === "preparing" && (
            <div>
              <Button onClick={() => void refreshStatus()}>Check again</Button>
            </div>
          )}
        </div>
        {dialogs}
      </>
    );
  }

  const variant = mode.variant;
  const lost = lostAt !== null ? lostRead(lastLive, lostAt, clock) : null;
  const facts = lost ? lost.facts : activityReadFailed ? null : activityFacts(activity, activityAt);
  const shownLiveLine =
    variant === "ended" || (activityReadFailed && lostAt === null)
      ? null
      : liveLine(facts, apps ?? [], disconnected, clock);
  const status_ = statusCopy(variant, reviewer, facts, clock, shownLiveLine !== null);
  // The time of the read that the lost state's numbers come from (Home board).
  const lostTime = lost?.time ?? null;
  const storage =
    status?.lifecycle.state === "unread"
      ? ({ state: "unread" } as const)
      : storageView(status?.storage ?? null, clock);
  const canAddStorage =
    storageOffered && !reviewer && variant === "on" && billing?.source === "paddle";
  const homeNotices = notices(variant, account, storage, exportOffered, canAddStorage);
  const first = isLive(variant) ? firstNoteLine(facts, clock) : null;
  const accountBanner = banner(variant, account, billing, clock, exportOffered);
  const levelState = levelsView(levels);
  const whatsNewSection = whatsNewView(whatsNew, clock);
  const bannerLabel = {
    fix_billing: consentCopy.readOnly.fixBilling,
    resubscribe: breakCopy.ended.resubscribe,
    resume: breakCopy.paused.resume,
  };

  return (
    <>
      <div className={`${styles.column} ${styles.homeColumn}`}>
        <StatusBlock
          live={live}
          headline={
            lostAt === null
              ? status_.headline
              : !lostTime || variant === "unread"
                ? "Can’t reach Evermatter."
                : variant === "on"
                  ? `Your memory, as of ${lostTime}`
                  : `${status_.headline} · as of ${lostTime}`
          }
          statusLine={status_.statusLine}
          liveLine={shownLiveLine}
          activityNote={variant === "ended" ? null : activityUnavailableText(activity)}
        >
          {whatsNewSection && (
            <WhatsNewLine
              view={whatsNewSection}
              open={whatsNewOpen}
              working={whatsNewBusy}
              leaving={whatsNewLeaving}
              failed={whatsNewFailed}
              onToggle={() => {
                if (!whatsNewLeaving) setWhatsNewOpen((value) => !value);
              }}
              onDismiss={() => void onWhatsNewDismiss(whatsNewSection.version)}
            />
          )}
        </StatusBlock>
        {whatsNewSection && (
          <WhatsNewDrawer
            view={whatsNewSection}
            open={whatsNewOpen}
            working={whatsNewBusy}
            failed={whatsNewFailed}
            onDismiss={() => void onWhatsNewDismiss(whatsNewSection.version)}
          />
        )}
        <div className={styles.columns}>
          <div className={styles.primaryColumn}>
            {message}
            {lostAt !== null && (
              <Notice
                layout="row"
                action={
                  <Button size="detail" onClick={() => void refreshStatus()}>
                    Try now
                  </Button>
                }
              >
                Can’t reach Evermatter. {lostTime ? `Showing what you saw at ${lostTime}. ` : null}
                {statusRetryAt
                  ? `Trying again in ${Math.max(0, Math.ceil((statusRetryAt - now) / 1000))}\u00a0s.`
                  : "Trying again."}
              </Notice>
            )}
            {homeNotices.map((notice) => (
              <Notice
                key={notice.key}
                layout="row"
                attention={notice.attention}
                action={
                  notice.actions.length ? (
                    <div className={styles.noticeActions}>
                      {notice.actions.map((action) =>
                        action === "copy_reference" && account ? (
                          <Button
                            key={action}
                            size="detail"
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
                            size="detail"
                            href={statusPageUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {breakCopy.connectError.statusPage}
                          </ButtonLink>
                        ) : action === "storage" ? (
                          <Button key={action} size="detail" onClick={openStorage}>
                            Add storage
                          </Button>
                        ) : action === "support" ? (
                          <ButtonLink
                            key={action}
                            size="detail"
                            href={productHref("/exomem/support")}
                          >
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
            ))}
            {factors.recommendation}
            {first && (
              <div className={styles.firstNote}>
                <span
                  className={live ? styles.firstDot : styles.firstDotQuiet}
                  aria-hidden="true"
                />
                <div className={styles.firstText}>
                  <span>Your first note</span>
                  <span className={styles.firstMeta}>{first}</span>
                </div>
              </div>
            )}
            {accountBanner && (
              <div>
                <Notice
                  layout="row"
                  action={
                    accountBanner.action ? (
                      <Button
                        variant="primary"
                        size="account"
                        working={billingBusy}
                        onClick={() =>
                          void onBilling(
                            accountBanner.action === "resubscribe" ? "checkout" : "portal",
                            "banner"
                          )
                        }
                      >
                        {bannerLabel[accountBanner.action]}
                      </Button>
                    ) : undefined
                  }
                >
                  {accountBanner.text}
                </Notice>
                {accountBanner.action && (
                  <div className={styles.billingStatus} role="alert">
                    {billingError?.control === "banner" ? billingError.text : null}
                  </div>
                )}
              </div>
            )}
            <ConnectedApps
              apps={apps}
              failed={appsFailed}
              ended={variant === "ended"}
              served={appsServed(variant)}
              checkoutAvailable={billing?.checkoutAvailable ?? false}
              disconnected={disconnected}
              onDisconnect={onDisconnect}
              onContext={onContext}
              contextOptions={appContextOptions(levelState)}
              connectorUrl={status?.connectorUrl ?? null}
              reviewer={reviewer}
              clock={clock}
              activeAppId={pulseApp?.id ?? null}
            />
            <Instructions levels={levelState} />
            <InvolvementLevels
              view={levelState}
              appNames={appsByContext(apps, disconnected)}
              pending={levelPending}
              message={levelMessage}
              onChange={(context, level, revision) => void onLevel(context, level, revision)}
            />
            <div className={styles.dataSection}>
              <YourData
                importControl={
                  !signedOut && !signingOut && account?.kind === "owner" && accountSnapshot ? (
                    <ImportDocuments
                      key={accountSnapshot.csrfToken}
                      csrfToken={accountSnapshot.csrfToken}
                      account={accountSnapshot.view.supportReference}
                      canStart={status?.importAvailable === true}
                      paste={paste}
                      storage={status?.storage ?? null}
                      onAccountLost={goToSignIn}
                    />
                  ) : undefined
                }
                {...exportControls}
                deletion={account?.kind ?? null}
                onDelete={() => setDeleteStep("ask")}
              />
            </div>
          </div>
          <div className={styles.secondaryColumn}>
            {accessLogOffered && (
              <a className={styles.inlineButton} href={productHref("/exomem/access-log")}>
                Access log
              </a>
            )}
            <PlanAndAccount
              plan={planView(variant, account, billing, clock)}
              storage={storage}
              email={shownEmail}
              emailControl={emailChange?.row}
              monthlyUpdateControl={
                !signedOut && !signingOut && account?.monthlyUpdateEmail ? (
                  <MonthlyUpdateEmail
                    view={account.monthlyUpdateEmail}
                    onSaved={() => void refreshAccount()}
                  />
                ) : undefined
              }
              onBilling={(kind) => void onBilling(kind, "plan")}
              billingBusy={billingBusy}
              billingMessage={billingError?.control === "plan" ? billingError.text : null}
              onStorage={canAddStorage ? openStorage : undefined}
              tenantLockControl={
                status?.tenantLock ? (
                  <TenantLockHome
                    enabled={account?.kind === "owner" && !signedOut && !signingOut}
                    email={account?.kind === "owner" ? account.email : null}
                    onSignedOut={goToSignIn}
                    notices={status.lockNotices}
                    onNoticeDismissed={lockNoticeDismissed}
                    onNoticesStale={() => void refreshStatus()}
                    revision={lockRevision}
                  />
                ) : undefined
              }
            />
            {factors.section}
          </div>
        </div>
        <div className={styles.footer}>Everything else happens in your assistant.</div>
        <SourceOffer release={status?.runningRelease} />
      </div>
      {dialogs}
    </>
  );
}

// The states before and after a working Home. The board draws none of them: the
// subscribe and preparing copy is the journey's (Appendix A; design.md (ad), (aa)), the
// rest is the current Home's.
const NOT_HOME_COPY: Record<
  "loading" | "subscribe" | "preparing" | "deleting" | "deleted",
  { headline: string; line: string | null }
> = {
  loading: { headline: "One moment.", line: "Checking your Evermatter…" },
  // The line carries the price when Paddle previews it: subscribeView writes it.
  subscribe: { headline: "Subscribe to finish setting up", line: null },
  preparing: { headline: inviteCopy.accepting.title, line: inviteCopy.accepting.lede },
  deleting: {
    headline: "Closing your Evermatter.",
    line: "Access is now closed while the private vault and its backups are removed.",
  },
  deleted: {
    headline: "This Evermatter has been removed.",
    line: "Your Evermatter Cloud account is gone. Any other Substrate account or product is unaffected.",
  },
};
