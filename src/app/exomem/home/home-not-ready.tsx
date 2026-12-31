"use client";

import { Button } from "@/components/exomem/Button";
import { inviteCopy } from "../_journey/copy";
import { PriceCard } from "../_journey/parts";
import { Hero } from "./home-chrome";
import { type HomePage, PageHead } from "./home-frame";
import { KeptDraft } from "./home-import";
import { BILLING_FAILED, PageMessage } from "./home-notices";
import { useHome } from "./home-provider";
import { type HomeMode, subscribeView } from "./home-view";
import styles from "./home.module.css";

type NotHome = Exclude<HomeMode["kind"], "home">;

const CHECKING = "Checking your Evermatter…";

// The states before and after a working Home. The board draws none of them: the
// subscribe and preparing copy is the journey's (Appendix A; design.md (ad), (aa)), the
// rest is the current Home's.
const COPY: Record<NotHome, { headline: string; line: string | null }> = {
  loading: { headline: "One moment.", line: CHECKING },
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

/** What stands in place of every page of Home while there is no working memory behind it. */
export function HomeNotReady({ kind, page }: { kind: NotHome; page: HomePage }) {
  const {
    account,
    billingBusy,
    failedBillingControl,
    friendOffer,
    lifecycle,
    onBilling,
    paste,
    pasteSession,
    price,
    refreshStatus,
    shownEmail,
    signingOut,
  } = useHome();
  if (kind === "loading" && page !== "overview") {
    // The title is there from the first moment, so nothing jumps when the page arrives.
    return (
      <>
        <PageHead page={page} />
        <PageMessage />
        <p className={styles.checking} aria-busy="true">
          {CHECKING}
        </p>
      </>
    );
  }
  const copy = COPY[kind];
  const subscribe = kind === "subscribe" ? subscribeView(friendOffer, price) : null;
  const reference = account?.supportReference ?? lifecycle.requestId ?? null;
  return (
    <div className={styles.notReady} aria-busy={kind === "loading" || undefined}>
      <Hero headline={copy.headline} line={subscribe ? subscribe.line : copy.line} />
      {subscribe?.friendCard ? <PriceCard {...subscribe.friendCard} /> : null}
      <PageMessage />
      {kind === "preparing" && !signingOut && pasteSession && paste.hasDraft && (
        <KeptDraft paste={paste} />
      )}
      {kind === "subscribe" && (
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
            {failedBillingControl === "subscribe" ? BILLING_FAILED : null}
          </div>
        </div>
      )}
      {(kind === "preparing" || kind === "deleting") && reference && (
        <span className={styles.rowMeta}>Support reference: {reference}</span>
      )}
      {/* The wrong account looks the same from here, and "Sign out" is at the foot. */}
      {(kind === "subscribe" || kind === "preparing" || kind === "deleting") && shownEmail && (
        <span className={styles.rowMeta}>Signed in as {shownEmail}</span>
      )}
      {kind === "preparing" && (
        <div>
          <Button size="row" onClick={() => void refreshStatus()}>
            Check again
          </Button>
        </div>
      )}
    </div>
  );
}
