"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { csrfCookie } from "@/lib/exomem-hosted/hosted-browser";
import {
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
  SignedOutError,
  type StatusRead,
} from "./home-api";
import { createActivityObserver, type ActivityEvent } from "./home-activity";
import type { Clock } from "./home-format";
import { createSingleFlight, type Lifecycle, nextStatusPollDelayMs } from "./home-state";
import { type AccountRead, homeMode, keepLiveRead, type LiveRead } from "./home-view";

/** Home reads activity, and the status poll, this often while the tab is visible. */
const REFRESH_MS = 30_000;
const LOADING: Lifecycle = { state: "loading", code: "TENANT_PREPARING", retryable: true };
// A first status read that fails is shown as unread, never as ready or as trouble it never read.
const UNREACHABLE: Lifecycle = { state: "unread", code: "STATUS_UNREAD", retryable: true };

function visibleNow(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

export type BillingControl = "subscribe" | "banner" | "plan";

export function useHomeReads(
  channelOn: boolean,
  signedOut: boolean,
  goToSignIn: () => void,
  detectReplacementSession: (installed: string) => boolean
) {
  const [status, setStatus] = useState<StatusRead | null>(null);
  const [accountSnapshot, setAccountSnapshot] = useState<{
    view: HomeAccount;
    csrfToken: string;
  } | null>(null);
  const account = accountSnapshot?.view ?? null;
  const [accountRead, setAccountRead] = useState<AccountRead>("loading");
  const [billing, setBilling] = useState<HomeBilling | null>(null);
  const [failedBillingControl, showFailedBilling] = useState<BillingControl | null>(null);
  // Counts each attempt's start and failure, so an older account read cannot hide a newer error.
  const billingRevision = useRef(0);
  const setFailedBillingControl = useCallback((control: BillingControl | null) => {
    billingRevision.current += 1;
    showFailedBilling(control);
  }, []);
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
  const lifecycle = status?.lifecycle ?? LOADING;
  const mode = homeMode(lifecycle, account, accountRead);
  const inHome = mode.kind === "home";
  const clock: Clock = useMemo(() => ({ now }), [now]);

  // A cookie can change while a request is away, before a focus or storage event arrives.
  const current = useCallback(
    () => mounted.current && !detectReplacementSession(csrfCookie()),
    [detectReplacementSession]
  );

  const refreshStatus = useCallback(async (): Promise<StatusRead | null> => {
    return statusFlight.current(async () => {
      const requestedSession = csrfCookie();
      if (!mounted.current || detectReplacementSession(requestedSession)) return null;
      try {
        const next = await readStatus();
        if (!current() || requestedSession !== csrfCookie()) return null;
        lastStatusAt.current = Date.now();
        setLostAt(null);
        setStatusRetryAt(null);
        setStatus(next);
        return next;
      } catch (error) {
        if (!current() || requestedSession !== csrfCookie()) return null;
        if (error instanceof SignedOutError) {
          goToSignIn();
          return null;
        }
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
              lockWait: null,
            }
        );
        return null;
      }
    });
  }, [current, goToSignIn, detectReplacementSession]);

  // A failed read keeps an account read before; with none, Home says it is unknown.
  const accountKnown = useRef(false);
  const monthlyUpdateRevision = useRef(0);
  const refreshAccount = useCallback(async () => {
    const requestCsrf = csrfCookie();
    const revision = monthlyUpdateRevision.current;
    const billingAtStart = billingRevision.current;
    if (!mounted.current || detectReplacementSession(requestCsrf)) return;
    try {
      const next = await readAccount();
      if (!current() || revision !== monthlyUpdateRevision.current) return;
      if (!next.csrfToken || next.csrfToken !== csrfCookie()) return;
      if (next.account) {
        accountKnown.current = true;
        setAccountSnapshot({ view: next.account, csrfToken: next.csrfToken });
        setBilling(next.billing);
        if (billingAtStart === billingRevision.current) showFailedBilling(null);
        setAccountRead("known");
      } else if (!accountKnown.current) {
        setAccountRead("failed");
      }
    } catch (error) {
      if (!current() || !requestCsrf || requestCsrf !== csrfCookie()) return;
      if (error instanceof SignedOutError) goToSignIn();
      else if (!accountKnown.current) setAccountRead("failed");
    }
  }, [current, goToSignIn, detectReplacementSession]);

  /** The list it read, or null when it could not be read. */
  const refreshApps = useCallback(async (): Promise<HomeApp[] | null> => {
    if (!current()) return null;
    try {
      const next = await readApps();
      if (!current()) return null;
      setApps(next);
      setAppsFailed(next === null);
      return next;
    } catch (error) {
      if (!current()) return null;
      if (error instanceof SignedOutError) goToSignIn();
      else setAppsFailed(true);
      return null;
    }
  }, [current, goToSignIn]);

  const refreshLevels = useCallback(async () => {
    if (!channelOn || !current()) return;
    try {
      const next = await readLevels();
      if (current()) setLevels(next);
    } catch (error) {
      if (!current()) return;
      if (error instanceof SignedOutError) goToSignIn();
    }
  }, [channelOn, current, goToSignIn]);

  // Once per page load, not on the 30 s refresh: the releases do not change while Home is open.
  const refreshWhatsNew = useCallback(async () => {
    if (!channelOn || !current()) return;
    try {
      const next = await readWhatsNew();
      if (current()) setWhatsNew(next);
    } catch (error) {
      if (!current()) return;
      if (error instanceof SignedOutError) goToSignIn();
    }
  }, [channelOn, current, goToSignIn]);

  const refreshActivity = useCallback(async () => {
    if (!channelOn || !current()) return;
    try {
      const next = await readActivity();
      if (!current()) return;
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
      if (!current()) return;
      if (error instanceof SignedOutError) goToSignIn();
      else setActivityReadFailed(true);
    }
  }, [channelOn, current, goToSignIn]);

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

  // "12 s ago" ticks in the browser.
  useEffect(() => {
    if (signedOut) return;
    const tick = window.setInterval(() => {
      if (visibleNow()) setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(tick);
  }, [signedOut]);

  return {
    status,
    setStatus,
    accountSnapshot,
    account,
    billing,
    failedBillingControl,
    setFailedBillingControl,
    lifecycle,
    mode,
    inHome,
    apps,
    setApps,
    appsFailed,
    disconnected,
    setDisconnected,
    levels,
    setLevels,
    whatsNew,
    setWhatsNew,
    activity,
    activityAt,
    activityPulse,
    activityReadFailed,
    lastLive,
    lostAt,
    statusRetryAt,
    now,
    clock,
    firstFullRead,
    refreshStatus,
    refreshAccount,
    refreshApps,
    monthlyUpdateSaved(saved?: HomeAccount["monthlyUpdateEmail"]) {
      // A read started before this save can still return the previous setting.
      if (saved) {
        monthlyUpdateRevision.current += 1;
        setAccountSnapshot((snapshot) =>
          snapshot?.view.monthlyUpdateEmail
            ? { ...snapshot, view: { ...snapshot.view, monthlyUpdateEmail: saved } }
            : snapshot
        );
      }
      void refreshAccount();
    },
    lockNoticeDismissed,
    isCurrent: current,
  };
}
