"use client";

import { productHref } from "@/lib/exomem/product-href";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, ButtonLink } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { StorageDialog } from "./home-storage";
import { ImportDocuments } from "./home-import";
import { HomePasteForm, useHomePaste } from "./home-paste";
import { AccountEmailChange } from "./account-email-change";
import {
  appPagePathHere,
  csrfCookie,
  EXOMEM_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { HOME_YOUR_DATA_ANCHOR } from "@/lib/exomem/home-anchors";
import { CLOUD_ENCRYPTED_EXPORT_FORMAT } from "@/lib/exomem/cloud-export-contract";
import {
  browserSupportsEncryptedExports,
  chooseBrowserExportDirectory,
  createBrowserExportRecipient,
  readBrowserExportIdentity,
  saveBrowserExport,
} from "@/lib/exomem-hosted/cloud-export-browser";
import { usePaddlePricePreview } from "@/lib/paddle";
import { PENDING_TRANSACTION_KEY } from "@/components/PaddleTransactionOpener";
import {
  billingDestination,
  disconnectApp,
  dismissWhatsNew,
  ExportAccountChangedError,
  type ExportProtection,
  type HomeAccount,
  type HomeActivity,
  type HomeApp,
  type HomeBilling,
  type HomeLevels,
  type HomeWhatsNew,
  NOT_RELEASED,
  readAccount,
  readActivity,
  readApps,
  readLevels,
  readStatus,
  readWhatsNew,
  requestDeletion,
  requestExportLink,
  setAppContext,
  SignedOutError,
  signOut,
  startExport,
  type LevelContext,
  type LevelKey,
  type StatusRead,
  writeLevel,
} from "./home-api";
import { breakCopy, consentCopy, inviteCopy } from "../_journey/copy";
import { PriceCard } from "../_journey/parts";
import { ConnectedApps } from "./home-apps";
import { PlanAndAccount, YourData } from "./home-account";
import { MonthlyUpdateEmail } from "./home-monthly-update";
import { HomeHeader, HomeWeb, StatusBlock } from "./home-chrome";
import {
  DeleteDialog,
  type DeleteStep,
  ReplaceExportDialog,
  SignedOutDialog,
} from "./home-dialogs";
import type { Clock } from "./home-format";
import { InvolvementLevels } from "./home-levels";
import { WhatsNewDrawer, WhatsNewLine } from "./home-whats-new";
import { createSingleFlight, type Lifecycle, nextStatusPollDelayMs } from "./home-state";
import {
  type AccountRead,
  activityFacts,
  activityUnavailableText,
  banner,
  deletionLinkMinutes,
  exportPredecessor,
  exportRefusalText,
  exportView,
  firstNoteLine,
  homeMode,
  appsServed,
  isLive,
  keepLiveRead,
  levelRefusalText,
  type LiveRead,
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
import { activityEventKey, createActivityObserver, type ActivityEvent } from "./home-activity";
import { SourceOffer } from "@/components/exomem/SourceOffer";
import { useHomeFactors } from "../_factors/home-factors";
import { lockCopy } from "../_lock/copy";
import { HeldRootProvider } from "../_lock/held-root";
import { readLockedCell, type LockStatus } from "../_lock/lock-api";
import type { LockedCellProof, LockedCellRefusal } from "../_lock/locked-cell";

const TenantLockHome = dynamic(() =>
  import("../_lock/lock-flow").then((module) => module.TenantLockHome)
);
const LockedCellGate = dynamic(() =>
  import("../_lock/locked-cell").then((module) => module.LockedCellGate)
);

/** Home reads activity, and the status poll, this often while the tab is visible. */
const REFRESH_MS = 30_000;
function subscribeToBrowserSession(notify: () => void) {
  const onSignIn = (event: StorageEvent) => {
    if (event.key === EXOMEM_SIGN_IN_EVENT_KEY) notify();
  };
  window.addEventListener("storage", onSignIn);
  window.addEventListener("focus", notify);
  document.addEventListener("visibilitychange", notify);
  return () => {
    window.removeEventListener("storage", onSignIn);
    window.removeEventListener("focus", notify);
    document.removeEventListener("visibilitychange", notify);
  };
}

function noBrowserSession() {
  return "";
}
/** A pending download link is asked for again this many times, this far apart. */
const LINK_ATTEMPTS = 3;
const LINK_RETRY_MS = 2_000;
const ENCRYPTED_EXPORT_BROWSER =
  "Use a browser that can save to a file, or request an encrypted export with the Evermatter CLI.";
const EXPORT_ACCOUNT_CHANGED = "The signed-in account changed. Reload Home before exporting.";
const BILLING_FAILED = "Billing didn’t open. Try again in a minute.";
type BillingControl = "subscribe" | "banner" | "plan";

const LOADING: Lifecycle = { state: "loading", code: "TENANT_PREPARING", retryable: true };
// A first status read that fails is shown as unread, never as ready or as trouble it never read.
const UNREACHABLE: Lifecycle = { state: "unread", code: "STATUS_UNREAD", retryable: true };

function visibleNow(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

export default function HomeClient({
  priceId,
  exportOffered,
  channelOn,
  statusPageUrl,
  storageOffered = false,
  accessLogOffered = false,
}: {
  priceId: string | null;
  /** Whether Home offers an export: the export flag (design.md deviation (s)). */
  exportOffered: boolean;
  /**
   * The Home channel's release flag. Off, its levels and activity routes answer 404, so
   * Home asks neither and leaves both out (design.md deviation (u)).
   */
  channelOn: boolean;
  /** "Status page ↗" on the trouble notice: always offered, `statusPageUrl()` supplies the address. */
  statusPageUrl: string;
  storageOffered?: boolean;
  accessLogOffered?: boolean;
  viewerOffered?: boolean;
}) {
  const [status, setStatus] = useState<StatusRead | null>(null);
  const [accountSnapshot, setAccountSnapshot] = useState<{
    view: HomeAccount;
    csrfToken: string;
  } | null>(null);
  const account = accountSnapshot?.view ?? null;
  const exportAccount = account?.kind === "owner" ? account.supportReference : null;
  const exportState = status?.exportSummary === NOT_RELEASED ? null : status?.exportSummary;
  const encryptedExportOffered = exportState?.new_export_format === CLOUD_ENCRYPTED_EXPORT_FORMAT;
  const encryptedExportId =
    exportState?.format === CLOUD_ENCRYPTED_EXPORT_FORMAT &&
    exportState.state !== "none" &&
    exportState.state !== "expired"
      ? exportState.export_id
      : null;
  const exportDecision = exportPredecessor(exportState);
  const [accountRead, setAccountRead] = useState<AccountRead>("loading");
  const [billing, setBilling] = useState<HomeBilling | null>(null);
  const [apps, setApps] = useState<HomeApp[] | null>(null);
  const [appsFailed, setAppsFailed] = useState(false);
  const [levels, setLevels] = useState<HomeLevels | typeof NOT_RELEASED | null>(
    channelOn ? null : NOT_RELEASED
  );
  const [activity, setActivity] = useState<HomeActivity | typeof NOT_RELEASED | null>(
    channelOn ? null : NOT_RELEASED
  );
  const [whatsNew, setWhatsNew] = useState<HomeWhatsNew | typeof NOT_RELEASED | null>(
    channelOn ? null : NOT_RELEASED
  );
  const [whatsNewBusy, setWhatsNewBusy] = useState(false);
  const [whatsNewFailed, setWhatsNewFailed] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const [whatsNewLeaving, setWhatsNewLeaving] = useState(false);
  // The browser's time when the activity arrived: ages are read on the cell's clock.
  const [activityAt, setActivityAt] = useState(0);
  const [activityPulse, setActivityPulse] = useState<ActivityEvent | null>(null);
  const observeActivity = useRef(createActivityObserver());
  useEffect(() => {
    if (!activityPulse) return;
    const timer = window.setTimeout(() => setActivityPulse(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [activityPulse]);
  const [now, setNow] = useState(() => Date.now());

  const [disconnected, setDisconnected] = useState<ReadonlySet<string>>(new Set());
  const [levelPending, setLevelPending] = useState<LevelContext | null>(null);
  const [levelMessage, setLevelMessage] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [replaceExport, setReplaceExport] = useState<{ id: string; csrf: string } | null>(null);
  const pendingProtectedExport = useRef<{
    account: string;
    id: string;
    protection: ExportProtection;
  } | null>(null);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  // An export of a locked cell, waiting on the unlock gate with the id and recipient it signs.
  const [lockedExport, setLockedExport] = useState<{
    status: LockStatus;
    exportId: string;
    protection: ExportProtection;
    ownerCsrf: string;
  } | null>(null);
  // Bumped when the gate closes, so the lock section rereads a request it used, started or ended.
  const [lockRevision, setLockRevision] = useState(0);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [billingBusy, setBillingBusy] = useState(false);
  const [billingError, setBillingError] = useState<{
    control: BillingControl;
    text: string;
  } | null>(null);
  const [pageMessage, setPageMessage] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const browserSession = useSyncExternalStore(
    subscribeToBrowserSession,
    csrfCookie,
    noBrowserSession
  );
  const [initialBrowserSession] = useState(() =>
    typeof document === "undefined" ? "" : csrfCookie()
  );
  const [accountReloading, setAccountReloading] = useState(false);
  const accountChanged =
    !signedOut &&
    (accountReloading || Boolean(browserSession && browserSession !== initialBrowserSession));
  const detectReplacementSession = useCallback(
    (installed: string) => {
      if (!installed || installed === initialBrowserSession) return false;
      setAccountReloading(true);
      return true;
    },
    [initialBrowserSession]
  );
  useEffect(() => {
    // A new sign-in needs a fresh server gate and a fresh copy of every owner-scoped view.
    if (accountChanged) window.location.reload();
  }, [accountChanged]);
  const pasteSession =
    channelOn &&
    !signedOut &&
    account?.kind === "owner" &&
    browserSession &&
    browserSession === accountSnapshot?.csrfToken
      ? browserSession
      : null;
  const paste = useHomePaste(
    pasteSession,
    pasteSession !== null &&
      !signingOut &&
      status?.importAvailable === true &&
      status.lifecycle.state === "ready"
  );
  const signOutResult = useRef<Promise<boolean> | null>(null);
  const goToSignIn = useCallback(async () => {
    // Wait for logout: late unauthorized reads redirect only when that logout failed.
    if (!(await signOutResult.current) && !detectReplacementSession(csrfCookie()))
      window.location.replace(appPagePathHere("/exomem/sign-in"));
  }, [detectReplacementSession]);
  const [deleteStep, setDeleteStep] = useState<DeleteStep | null>(null);
  const [storageOpen, setStorageOpen] = useState(false);
  const [deleteMinutes, setDeleteMinutes] = useState<number | null>(null);
  const [referenceCopied, setReferenceCopied] = useState(false);
  const lockNoticeDismissed = useCallback((noticeId: string) => {
    setStatus((current) =>
      current
        ? {
            ...current,
            lockNotices: current.lockNotices.filter((notice) => notice.noticeId !== noticeId),
          }
        : current
    );
  }, []);

  const mounted = useRef(true);
  const statusFlight = useRef(createSingleFlight<StatusRead | null>());
  const lastStatusAt = useRef<number | null>(null);
  const [lostAt, setLostAt] = useState<number | null>(null);
  const [statusRetryAt, setStatusRetryAt] = useState<number | null>(null);
  const [activityReadFailed, setActivityReadFailed] = useState(false);
  // The last activity read that reached the cell: the lost state shows its numbers.
  const [lastLive, setLastLive] = useState<LiveRead | null>(null);
  useEffect(() => {
    try {
      const returned = window.sessionStorage.getItem(PENDING_TRANSACTION_KEY);
      if (returned)
        window.location.replace(
          appPagePathHere(`/exomem/setup?_ptxn=${encodeURIComponent(returned)}`)
        );
    } catch {
      /* The URL return works when browser storage is unavailable. */
    }
  }, []);

  const lifecycle = status?.lifecycle ?? LOADING;
  const mode = homeMode(lifecycle, account, accountRead);
  const friendOffer = account?.plan.friendPrice ?? null;
  // Paddle is asked for the usual price only while Home asks an owner without a friend
  // offer to subscribe.
  const price = usePaddlePricePreview(
    mode.kind === "subscribe" && showsUsualPrice(friendOffer) ? priceId : null
  );
  const inHome = mode.kind === "home";
  const clock: Clock = useMemo(() => ({ now }), [now]);

  // --- Reads ---

  const refreshStatus = useCallback(async (): Promise<StatusRead | null> => {
    return statusFlight.current(async () => {
      const requestedSession = csrfCookie();
      if (detectReplacementSession(requestedSession)) return null;
      try {
        const next = await readStatus();
        if (requestedSession !== csrfCookie()) return null;
        if (mounted.current) {
          lastStatusAt.current = Date.now();
          setLostAt(null);
          setStatusRetryAt(null);
          setStatus(next);
        }
        return next;
      } catch (error) {
        if (requestedSession !== csrfCookie()) return null;
        if (error instanceof SignedOutError) {
          goToSignIn();
          return null;
        }
        if (mounted.current) {
          setLostAt(lastStatusAt.current ?? 0);
          setStatus(
            (current) =>
              current ?? {
                lifecycle: UNREACHABLE,
                importAvailable: false,
                storage: null,
                exportSummary: null,
                connectorUrl: null,
                tenantLock: false,
                lockNotices: [],
              }
          );
        }
        return null;
      }
    });
  }, [goToSignIn, detectReplacementSession]);

  // A failed read keeps an account read before; with none, Home says it is unknown.
  const accountKnown = useRef(false);
  const refreshAccount = useCallback(async () => {
    const requestCsrf = csrfCookie();
    if (detectReplacementSession(requestCsrf)) return;
    try {
      const next = await readAccount();
      if (!mounted.current) return;
      if (!next.csrfToken || next.csrfToken !== csrfCookie()) return;
      if (next.account) {
        accountKnown.current = true;
        setAccountSnapshot({ view: next.account, csrfToken: next.csrfToken });
        setBilling(next.billing);
        setAccountRead("known");
      } else if (!accountKnown.current) {
        setAccountRead("failed");
      }
    } catch (error) {
      if (!requestCsrf || requestCsrf !== csrfCookie()) return;
      if (error instanceof SignedOutError) goToSignIn();
      else if (mounted.current && !accountKnown.current) setAccountRead("failed");
    }
  }, [goToSignIn, detectReplacementSession]);

  const refreshEmailAccount = useCallback(() => {
    void refreshAccount();
  }, [refreshAccount]);

  const refreshApps = useCallback(async () => {
    try {
      const next = await readApps();
      if (!mounted.current) return;
      setApps(next);
      setAppsFailed(next === null);
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else if (mounted.current) setAppsFailed(true);
    }
  }, [goToSignIn]);

  const refreshLevels = useCallback(async () => {
    if (!channelOn) return;
    try {
      const next = await readLevels();
      if (mounted.current) setLevels(next);
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
    }
  }, [channelOn, goToSignIn]);

  // Once per page load, not on the 30 s refresh: the releases do not change while Home is open.
  const refreshWhatsNew = useCallback(async () => {
    if (!channelOn) return;
    try {
      const next = await readWhatsNew();
      if (mounted.current) setWhatsNew(next);
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
    }
  }, [channelOn, goToSignIn]);

  const refreshActivity = useCallback(async () => {
    if (!channelOn) return;
    try {
      const next = await readActivity();
      if (!mounted.current) return;
      setActivity(next);
      const readAt = Date.now();
      setLastLive((kept) => keepLiveRead(kept, next, readAt));
      if (next !== NOT_RELEASED) {
        const fresh = observeActivity.current(next);
        if (fresh) setActivityPulse(fresh);
      }
      setActivityAt(Date.now());
      setActivityReadFailed(false);
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else if (mounted.current) setActivityReadFailed(true);
    }
  }, [channelOn, goToSignIn]);

  // Status: on load, then quickly while the cell changes state, else every 30 s.
  useEffect(() => {
    if (signedOut) return;
    mounted.current = true;
    let cancelled = false;
    let timer: number | undefined;
    let attempt = 0;
    let failures = 0;
    async function poll() {
      // An account that could not be read is asked for again with each status read.
      if (attempt > 0 && !accountKnown.current && visibleNow()) void refreshAccount();
      const next = visibleNow() ? await refreshStatus() : null;
      if (cancelled) return;
      const lifecycleNow = next?.lifecycle;
      if (lifecycleNow?.state === "deleted") return;
      const fast = lifecycleNow ? nextStatusPollDelayMs(lifecycleNow, attempt) : null;
      attempt += 1;
      const delay =
        next || !visibleNow() ? (fast ?? REFRESH_MS) : Math.min(60_000, 8_000 * 2 ** failures++);
      if (next) failures = 0;
      else if (visibleNow()) setStatusRetryAt(Date.now() + delay);
      timer = window.setTimeout(() => void poll(), delay);
    }
    async function start() {
      await Promise.all([poll(), refreshAccount()]);
    }
    void start();
    return () => {
      cancelled = true;
      mounted.current = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [refreshStatus, refreshAccount, signedOut]);

  // The rest of Home reads once the page knows it is Home, and again on a return to the
  // tab, unless the last full read is under 30 s old.
  const lastFullRead = useRef(0);
  const [firstFullRead, setFirstFullRead] = useState(false);
  useEffect(() => {
    if (!inHome || signedOut) return;
    async function load() {
      lastFullRead.current = Date.now();
      await Promise.all([refreshApps(), refreshLevels(), refreshActivity(), refreshWhatsNew()]);
      if (mounted.current) setFirstFullRead(true);
    }
    void load();
    const activityTimer = window.setInterval(() => {
      if (visibleNow()) void refreshActivity();
    }, REFRESH_MS);
    const onVisible = () => {
      if (!visibleNow() || Date.now() - lastFullRead.current < REFRESH_MS) return;
      lastFullRead.current = Date.now();
      void refreshStatus();
      void refreshAccount();
      void refreshApps();
      void refreshLevels();
      void refreshActivity();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(activityTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [
    inHome,
    signedOut,
    refreshStatus,
    refreshAccount,
    refreshApps,
    refreshLevels,
    refreshActivity,
    refreshWhatsNew,
  ]);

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

  // "12 s ago" ticks in the browser.
  useEffect(() => {
    const tick = window.setInterval(() => {
      if (visibleNow()) setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(tick);
  }, []);

  // --- Actions ---

  async function onSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setPageMessage(null);
    const result = signOut().catch(() => false);
    signOutResult.current = result;
    const ok = await result;
    setSigningOut(false);
    if (ok) {
      setSignedOut(true);
    } else {
      signOutResult.current = null;
      setPageMessage("We could not sign you out. Your session is still active. Try again.");
    }
  }

  async function onBilling(kind: "portal" | "checkout", control: BillingControl) {
    if (kind === "checkout") {
      window.location.assign(appPagePathHere("/exomem/setup"));
      return;
    }
    setBillingBusy(true);
    try {
      const destination = await billingDestination(kind);
      if (destination) {
        window.location.assign(destination);
        return;
      }
      setBillingError({ control, text: BILLING_FAILED });
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else setBillingError({ control, text: BILLING_FAILED });
    } finally {
      if (mounted.current) setBillingBusy(false);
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
            if (!mounted.current) return;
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
      if (mounted.current) setWhatsNewBusy(false);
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
      if (mounted.current) setLevelPending(null);
    }
  }

  function askToReplaceExport(id: string) {
    setReplaceExport({ id, csrf: accountSnapshot?.csrfToken ?? "" });
  }

  async function onExport(predecessor?: string, confirmedCsrf?: string) {
    const ownerCsrf = confirmedCsrf ?? accountSnapshot?.csrfToken ?? "";
    if (predecessor && !encryptedExportOffered) {
      void refreshStatus();
      return;
    }
    if (!predecessor) {
      // An expired export is already gone: the click names it as predecessor.
      if (exportDecision.kind === "supersede") predecessor = exportDecision.id;
      else if (encryptedExportOffered && exportDecision.kind === "ask") {
        askToReplaceExport(exportDecision.id);
        return;
      }
    }
    setExportBusy(true);
    setExportMessage(null);
    try {
      let exportId = crypto.randomUUID();
      let protection: ExportProtection | undefined;
      if (encryptedExportOffered) {
        if (!exportAccount || !browserSupportsEncryptedExports()) {
          setExportMessage(ENCRYPTED_EXPORT_BROWSER);
          return;
        }
        const pending = pendingProtectedExport.current;
        if (
          pending?.account === exportAccount &&
          pending.protection.supersedes_export_id === predecessor
        ) {
          exportId = pending.id;
          protection = pending.protection;
        } else {
          protection = {
            recipient: await createBrowserExportRecipient(exportAccount, exportId),
            ...(predecessor ? { supersedes_export_id: predecessor } : {}),
          };
          pendingProtectedExport.current = { account: exportAccount, id: exportId, protection };
        }
      }
      if (protection && status?.tenantLock) {
        const lock = await readLockedCell();
        if (lock.kind === "unknown") {
          if (lock.signedOut) void goToSignIn();
          else {
            setExportMessage(lockCopy.lockUnreadable);
            // The lock section rereads too, so it marks what it shows as not current.
            setLockRevision((revision) => revision + 1);
          }
          return;
        }
        if (lock.kind === "locked") {
          setLockedExport({ status: lock.status, exportId, protection, ownerCsrf });
          return;
        }
      }
      const result = await startExport(exportId, protection, protection ? ownerCsrf : undefined);
      pendingProtectedExport.current = null;
      if (result.kind === "started") {
        setStatus((current) => (current ? { ...current, exportSummary: result.summary } : current));
      } else {
        setExportMessage(exportRefusalText(result.code, result.retryAfterMs, { now: Date.now() }));
        if (result.code === "EXPORT_IN_PROGRESS" || result.code === "EXPORT_CONFLICT") {
          void refreshStatus();
        }
      }
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else if (error instanceof ExportAccountChangedError) setExportMessage(EXPORT_ACCOUNT_CHANGED);
      else setExportMessage(exportRefusalText("FAILED", null, { now: Date.now() }));
    } finally {
      if (mounted.current) setExportBusy(false);
    }
  }

  async function runLockedExport(lock: LockedCellProof): Promise<LockedCellRefusal> {
    if (!lockedExport) return null;
    const { exportId, protection, ownerCsrf } = lockedExport;
    try {
      const result = await startExport(exportId, protection, ownerCsrf, lock ?? undefined);
      if (result.kind === "started") {
        pendingProtectedExport.current = null;
        setStatus((current) => (current ? { ...current, exportSummary: result.summary } : current));
        closeLockedExport();
        return null;
      }
      const text = exportRefusalText(result.code, result.retryAfterMs, { now: Date.now() });
      // An export already running or replaced answers with no text: Home's status shows it.
      if (text === null) {
        void refreshStatus();
        closeLockedExport();
        return null;
      }
      return { code: result.code, text };
    } catch (error) {
      if (error instanceof SignedOutError) void goToSignIn();
      if (error instanceof ExportAccountChangedError)
        return { code: null, text: EXPORT_ACCOUNT_CHANGED };
      return { code: null, text: lockCopy.failed };
    }
  }

  function closeLockedExport() {
    setLockedExport(null);
    setLockRevision((revision) => revision + 1);
  }

  async function onDownload(exportId: string) {
    const ownerCsrf = accountSnapshot?.csrfToken ?? "";
    setDownloadBusy(true);
    setExportMessage(null);
    try {
      let save: { directory: FileSystemDirectoryHandle; identity: string } | null = null;
      if (encryptedExportId === exportId) {
        if (!exportAccount || !browserSupportsEncryptedExports()) {
          setExportMessage(ENCRYPTED_EXPORT_BROWSER);
          return;
        }
        const identity = await readBrowserExportIdentity(exportAccount, exportId);
        if (!identity) {
          setExportMessage(
            "Open the browser that requested this export, or start a new export here."
          );
          return;
        }
        const directory = await chooseBrowserExportDirectory();
        if (!directory) return;
        save = { directory, identity };
      }
      for (let attempt = 1; attempt <= LINK_ATTEMPTS; attempt += 1) {
        const link = await requestExportLink(exportId, save !== null, save ? ownerCsrf : undefined);
        if (link.kind === "encrypted" && save) {
          await saveBrowserExport(save.directory, save.identity, link.link);
          return;
        }
        if (link.kind === "link") {
          // The link is an attachment that lasts minutes; it is used now and never kept.
          window.location.assign(link.url);
          return;
        }
        if (link.kind === "refused") {
          // Expired or not ready: the status poll shows which.
          void refreshStatus();
          if (link.code !== "EXPORT_EXPIRED" && link.code !== "EXPORT_NOT_READY") {
            setExportMessage("The download didn’t start. Try again in a minute.");
          }
          return;
        }
        if (attempt < LINK_ATTEMPTS) {
          await new Promise((resolve) => window.setTimeout(resolve, LINK_RETRY_MS));
        }
      }
      setExportMessage("The download link isn’t ready yet. Try again in a minute.");
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else if (error instanceof ExportAccountChangedError) setExportMessage(EXPORT_ACCOUNT_CHANGED);
      else if (encryptedExportId === exportId)
        setExportMessage("The ZIP wasn’t saved. Try downloading it again.");
      else setExportMessage("The download didn’t start. Try again in a minute.");
    } finally {
      if (mounted.current) setDownloadBusy(false);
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
        window.setTimeout(() => mounted.current && setReferenceCopied(false), 1800);
      },
      () => undefined
    );
  }

  // Sign-in protection: the recommendation, the "Sign-in" section and its dialog (task 7.3).
  const factors = useHomeFactors({
    enabled: account?.kind === "owner" && !signedOut && !signingOut,
    email: account?.kind === "owner" ? account.email : null,
    onSignedOut: goToSignIn,
    onLockStale: () => setLockRevision((revision) => revision + 1),
  });

  // --- Render ---

  if (accountChanged) return null;

  const reviewer = account?.kind === "reviewer";
  const shownEmail = account ? (reviewer ? "reviewer (sample account)" : account.email) : null;
  const header = (
    <HomeHeader
      email={shownEmail}
      onSignOut={() => void onSignOut()}
      signingOut={signingOut}
      live={lostAt === null && mode.kind === "home" && isLive(mode.variant)}
      activityKey={
        lostAt === null && !activityReadFailed && activityPulse
          ? activityEventKey(activityPulse)
          : undefined
      }
    />
  );
  const dialogs = (
    <>
      <DeleteDialog
        step={deleteStep}
        linkMinutes={deleteMinutes}
        exportOffered={exportOffered}
        accessLogOffered={accessLogOffered}
        onSend={() => void onSendDeletion()}
        onClose={() => setDeleteStep(null)}
      />
      <SignedOutDialog
        open={signedOut}
        onDone={() => window.location.replace(appPagePathHere("/exomem"))}
      />
      <ReplaceExportDialog
        open={replaceExport !== null}
        onReplace={() => {
          if (replaceExport) void onExport(replaceExport.id, replaceExport.csrf);
          setReplaceExport(null);
        }}
        onClose={() => setReplaceExport(null)}
      />
      {lockedExport ? (
        <LockedCellGate
          status={lockedExport.status}
          operation="exportLockedCell"
          arguments={{
            exportId: lockedExport.exportId,
            recipient: lockedExport.protection.recipient,
            supersedesExportId: lockedExport.protection.supersedes_export_id ?? null,
          }}
          email={account?.kind === "owner" ? account.email : null}
          run={runLockedExport}
          onClose={closeLockedExport}
          onSignedOut={() => void goToSignIn()}
        />
      ) : null}
    </>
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
        <HomeWeb live={false} />
        {header}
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
  const live = isLive(variant) && lostAt === null;
  const lost = lostAt !== null ? lostRead(lastLive, lostAt, clock) : null;
  const facts = lost ? lost.facts : activityReadFailed ? null : activityFacts(activity, activityAt);
  const pulseAppIndex = activityPulse?.app_id
    ? (apps?.findIndex((app) => app.id === activityPulse.app_id) ?? -1)
    : -1;
  const pulseApp =
    live &&
    !activityReadFailed &&
    pulseAppIndex >= 0 &&
    apps &&
    !disconnected.has(apps[pulseAppIndex].id)
      ? apps[pulseAppIndex]
      : null;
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
  const openStorage = () => setStorageOpen(true);
  const homeNotices = notices(variant, account, storage, exportOffered, canAddStorage);
  const first = isLive(variant) ? firstNoteLine(facts, clock) : null;
  const accountBanner = banner(variant, account, billing, clock, exportOffered);
  const exportRow = exportState ? exportView(exportState, clock) : null;
  const levelState = levelsView(levels);
  const whatsNewSection = whatsNewView(whatsNew, clock);
  const codingLevel =
    levels && levels !== NOT_RELEASED && levels.state === "live"
      ? levels.levels.coding.level
      : "balanced";
  const bannerLabel = {
    fix_billing: consentCopy.readOnly.fixBilling,
    resubscribe: breakCopy.ended.resubscribe,
    resume: breakCopy.paused.resume,
  };

  // Keep the header mounted across loading, but drop the held key when the owner leaves Home.
  const home = (
    <HeldRootProvider>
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
              startLevel={codingLevel}
              reviewer={reviewer}
              clock={clock}
              activeAppId={pulseApp?.id ?? null}
            />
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
                exportRow={exportRow}
                exportBusy={exportBusy}
                exportMessage={exportMessage}
                downloadBusy={downloadBusy}
                onExport={() => void onExport()}
                onDownload={(exportId) => void onDownload(exportId)}
                onReplaceExport={
                  encryptedExportOffered && exportDecision.kind === "ask" && !exportBusy
                    ? () => askToReplaceExport(exportDecision.id)
                    : undefined
                }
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
              emailControl={
                !signedOut && !signingOut && account?.kind === "owner" && accountSnapshot ? (
                  <AccountEmailChange
                    key={`${accountSnapshot.csrfToken}:${account.email}`}
                    account={account}
                    csrfToken={accountSnapshot.csrfToken}
                    onAccountChanged={refreshEmailAccount}
                    onAccountRefresh={refreshEmailAccount}
                  />
                ) : undefined
              }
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
      {factors.dialog}
      {storageOpen && account?.kind === "owner" && (
        <StorageDialog
          key={account.email}
          email={account.email}
          onClose={() => {
            setStorageOpen(false);
            void refreshStatus();
            void refreshAccount();
          }}
          onAccountLost={goToSignIn}
        />
      )}
    </HeldRootProvider>
  );
  return (
    <>
      <HomeWeb
        live={live}
        lost={lostAt !== null}
        activity={
          !activityReadFailed && activityPulse
            ? {
                kind: activityPulse.action === "saved" ? "save" : "recall",
                key: activityEventKey(activityPulse),
                ...(pulseApp ? { from: pulseAppIndex, of: apps!.length } : {}),
              }
            : undefined
        }
      />
      {header}
      {home}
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
