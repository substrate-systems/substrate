"use client";

import { useSelectedLayoutSegment } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  appPagePathHere,
  csrfCookie,
  EXOMEM_SIGN_IN_EVENT_KEY,
} from "@/lib/exomem-hosted/hosted-browser";
import { PENDING_TRANSACTION_KEY } from "@/components/PaddleTransactionOpener";
import { signOut } from "./home-api";
import { useAccountEmailChange } from "./account-email-change";
import { StorageDialog } from "./home-storage";
import { ImportProvider } from "./home-import";
import { useHomeActions } from "./home-actions";
import { ConnectPane, type Connectable } from "./home-connect";
import { DeleteDialog, SignedOutDialog } from "./home-dialogs";
import { HomeFrame, homePageOf, type HomePage } from "./home-frame";
import { useLiveView } from "./home-live-view";
import { HomeNotReady } from "./home-not-ready";
import { HomeWeb } from "./home-web";
import { WhatsNewPane } from "./home-whats-new";
import { useHomePaste } from "./home-paste";
import { activityEventKey } from "./home-activity";
import { usePaddlePricePreview } from "@/lib/paddle";
import { isLive, showsUsualPrice } from "./home-view";
import { useHomeExport } from "./home-export";
import { useHomeFactors } from "../_factors/home-factors";
import { HeldRootProvider } from "../_lock/held-root";
import { useHomeReads } from "./home-reads";
import { LibraryStore } from "./library-store";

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

type HomeOptions = {
  priceId: string | null;
  /** Whether Home offers an export: the export flag (design.md deviation (s)). */
  exportOffered: boolean;
  /**
   * The Home channel's release flag. Off, its levels and activity routes answer 404, so
   * Home asks neither and leaves both out (design.md deviation (u)).
   */
  channelOn: boolean;
  /** "Service status" in the foot and on the trouble notice; `statusPageUrl()` supplies it. */
  statusPageUrl: string;
  storageOffered?: boolean;
  accessLogOffered?: boolean;
  viewerOffered?: boolean;
  libraryOffered?: boolean;
  collectionsOffered?: boolean;
};

const HomeContext = createContext<ReturnType<typeof useHomeWork> | null>(null);

export function useHome() {
  const home = useContext(HomeContext);
  if (!home) throw new Error("Home needs a HomeProvider");
  return home;
}

export function HomeProvider({ children, ...options }: HomeOptions & { children: ReactNode }) {
  const browserSession = useSyncExternalStore(
    subscribeToBrowserSession,
    csrfCookie,
    noBrowserSession
  );
  const [initialBrowserSession] = useState(() =>
    typeof document === "undefined" ? "" : csrfCookie()
  );
  const [accountReloading, setAccountReloading] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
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
    if (!accountChanged) return;
    // What the account before this one searched and filtered stands behind the "#".
    if (window.location.hash)
      window.history.replaceState(window.history.state, "", window.location.pathname);
    window.location.reload();
  }, [accountChanged]);
  if (accountChanged) return null;
  return (
    <HomeSession
      options={options}
      signedOut={signedOut}
      setSignedOut={setSignedOut}
      browserSession={browserSession}
      detectReplacementSession={detectReplacementSession}
    >
      {children}
    </HomeSession>
  );
}

type Session = {
  options: HomeOptions;
  signedOut: boolean;
  setSignedOut: (value: boolean) => void;
  browserSession: string;
  detectReplacementSession: (installed: string) => boolean;
};

function useHomeWork({
  options,
  browserSession,
  detectReplacementSession,
  signedOut,
  setSignedOut,
}: Session) {
  const [pageMessage, setPageMessage] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const signOutResult = useRef<Promise<boolean> | null>(null);
  const goToSignIn = useCallback(async () => {
    // Wait for logout: late unauthorized reads redirect only when that logout failed.
    if (!(await signOutResult.current) && !detectReplacementSession(csrfCookie()))
      window.location.replace(appPagePathHere("/exomem/sign-in"));
  }, [detectReplacementSession]);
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
      // The pages stay behind the closing words, so what they showed of the memory goes now.
      library.close();
    } else {
      signOutResult.current = null;
      setPageMessage("We could not sign you out. Your session is still active. Try again.");
    }
  }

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

  const reads = useHomeReads(options.channelOn, signedOut, goToSignIn, detectReplacementSession);
  const {
    account,
    accountSnapshot,
    status,
    mode,
    lostAt,
    apps,
    disconnected,
    activityPulse,
    activityReadFailed,
  } = reads;
  const friendOffer = account?.plan.friendPrice ?? null;
  // Paddle is asked for the usual price only while Home asks an owner without a friend
  // offer to subscribe.
  const price = usePaddlePricePreview(
    !signedOut && mode.kind === "subscribe" && showsUsualPrice(friendOffer) ? options.priceId : null
  );
  const pasteSession =
    options.channelOn &&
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
  const owner =
    reads.inHome && !signedOut && !signingOut && account?.kind === "owner" ? accountSnapshot : null;
  const emailChange = useAccountEmailChange(owner, reads.refreshAccount);
  const [lockRevision, setLockRevision] = useState(0);
  const onLockStale = () => {
    setLockRevision((revision) => revision + 1);
    // Overview shows the request that waits, and it comes with the status.
    void reads.refreshStatus();
  };
  const { controls: exportControls, dialogs: exportDialogs } = useHomeExport(
    reads,
    goToSignIn,
    onLockStale
  );
  const factors = useHomeFactors({
    enabled: account?.kind === "owner" && !signedOut && !signingOut,
    email: account?.kind === "owner" ? account.email : null,
    onSignedOut: goToSignIn,
    onLockStale,
  });
  const [storageOpen, setStorageOpen] = useState(false);
  const [library] = useState(() => new LibraryStore());
  // A name, a filter and a searched word stand behind the "#", and go with what was read.
  useEffect(
    () =>
      library.subscribe(() => {
        if (!library.lost || !window.location.hash) return;
        window.history.replaceState(window.history.state, "", window.location.pathname);
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      }),
    [library]
  );
  const actions = useHomeActions(reads, goToSignIn);
  /** The app that Apps shows. It stays the same one when the owner comes back to the page. */
  const [shownApp, showApp] = useState<string | null>(null);
  /** The app whose way in is open, over whichever page asked for it. */
  const [connecting, connect] = useState<Connectable | null>(null);
  const liveView = useLiveView(account?.supportReference ?? null);
  // The drawing, the logo and the app light up only for someone who asked for it.
  const pulse =
    liveView && reads.inHome && lostAt === null && !activityReadFailed ? activityPulse : null;
  const reviewer = account?.kind === "reviewer";
  const shownEmail = account ? (reviewer ? "reviewer (sample account)" : account.email) : null;
  const live = lostAt === null && mode.kind === "home" && isLive(mode.variant);
  const pulseAppIndex = pulse?.app_id
    ? (apps?.findIndex((app) => app.id === pulse.app_id) ?? -1)
    : -1;
  const pulseApp =
    live && pulseAppIndex >= 0 && apps && !disconnected.has(apps[pulseAppIndex].id)
      ? apps[pulseAppIndex]
      : null;
  return {
    ...options,
    price,
    friendOffer,
    factors,
    lockRevision,
    exportControls,
    exportDialogs,
    emailChange,
    owner,
    library,
    storageOpen,
    openStorage: () => setStorageOpen(true),
    closeStorage() {
      setStorageOpen(false);
      void reads.refreshStatus();
      void reads.refreshAccount();
    },
    paste,
    pasteSession,
    shownEmail,
    reviewer,
    live,
    pulse,
    pulseApp,
    pulseAppIndex,
    liveView,
    shownApp,
    showApp,
    connecting,
    connect,
    ...actions,
    ...reads,
    goToSignIn,
    signingOut,
    signedOut,
    onSignOut,
    pageMessage,
  };
}

function HomeSession({ children, ...session }: Session & { children: ReactNode }) {
  const home = useHomeWork(session);
  const page = homePageOf(useSelectedLayoutSegment());
  const { account, apps, deletion, inHome, live, lostAt, mode, news, pulse, pulseApp } = home;
  // Before the first subscription, and after the last day, there is no page to go to.
  const reachable: HomePage | null = inHome || mode.kind === "loading" ? page : null;
  return (
    <HomeContext.Provider value={home}>
      {/* The pages change under the owner's work; the held key goes when the owner leaves Home. */}
      <HeldRootProvider active={inHome && !home.signedOut}>
        <ImportProvider
          owner={
            home.owner && {
              csrfToken: home.owner.csrfToken,
              account: home.owner.view.supportReference,
              canStart: home.status?.importAvailable === true,
              paste: home.paste,
              storage: home.status?.storage ?? null,
              onAccountLost: home.goToSignIn,
            }
          }
        >
          <HomeWeb
            live={live && home.liveView}
            lost={inHome && lostAt !== null}
            reading={page === "library" || page === "collections" || page === "plans"}
            activity={
              pulse
                ? {
                    kind: pulse.action === "saved" ? "save" : "recall",
                    key: activityEventKey(pulse),
                    ...(pulseApp ? { from: home.pulseAppIndex, of: apps!.length } : {}),
                  }
                : undefined
            }
          />
          <HomeFrame
            page={reachable}
            libraryOffered={home.libraryOffered}
            collectionsOffered={home.collectionsOffered}
            live={live}
            activityKey={pulse ? activityEventKey(pulse) : undefined}
            news={news && { unread: news.unread, onOpen: news.onOpen }}
            statusPageUrl={home.statusPageUrl}
            onSignOut={() => void home.onSignOut()}
            signingOut={home.signingOut}
          >
            {mode.kind === "home" ? children : <HomeNotReady kind={mode.kind} page={page} />}
          </HomeFrame>
        </ImportProvider>
        {home.emailChange?.dialog}
        <SignedOutDialog
          open={home.signedOut}
          onDone={() => window.location.replace(appPagePathHere("/exomem"))}
        />
        {inHome && !home.signedOut && home.exportDialogs}
        {inHome && home.factors.dialog}
        {inHome && !home.signedOut && home.storageOpen && account?.kind === "owner" && (
          <StorageDialog
            key={account.email}
            email={account.email}
            onClose={home.closeStorage}
            isCurrent={home.isCurrent}
            onAccountLost={home.goToSignIn}
          />
        )}
        <DeleteDialog
          step={deletion.step}
          linkMinutes={deletion.linkMinutes}
          exportOffered={home.exportOffered}
          accessLogOffered={home.accessLogOffered}
          onSend={deletion.onSend}
          onClose={deletion.onClose}
        />
        {news?.open && <WhatsNewPane {...news} />}
        {inHome && home.connecting && (
          <ConnectPane app={home.connecting} onClose={() => home.connect(null)} />
        )}
      </HeldRootProvider>
    </HomeContext.Provider>
  );
}
