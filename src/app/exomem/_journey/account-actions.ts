"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { HOME_YOUR_DATA_ANCHOR } from "@/lib/exomem/home-anchors";
import {
  appPagePathHere,
  HostedBrowserError,
  postPrivateJson,
  settledCheckoutDestination,
} from "@/lib/exomem-hosted/hosted-browser";
import { usePaddle } from "@/lib/paddle";
import { breakCopy } from "./copy";

const SETTLE_ATTEMPTS = 10;
const SETTLE_INTERVAL_MS = 2000;

// After the Paddle overlay reports a completed payment, ask the server to settle
// the checkout. It answers with the next page: the consent page while an OAuth
// request is live, otherwise Home. Paddle can take a few seconds to mark the
// transaction complete, so this retries. Null means "ask the server again by
// reloading": the payment webhook settled the account first, or the attempts ran
// out, and the server computes the next step from the account either way.
async function settleCheckout(transactionId: string): Promise<string | null> {
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
    let settledElsewhere = false;
    try {
      const destination = settledCheckoutDestination(
        await postPrivateJson("/api/evermatter/billing/checkout", { transactionId })
      );
      if (destination) return destination;
    } catch (error) {
      // The checkout route refuses a transaction whose account already has its
      // provider customer, which is what the payment webhook records.
      settledElsewhere = error instanceof HostedBrowserError && error.status === 403;
    }
    await new Promise((resolve) => window.setTimeout(resolve, SETTLE_INTERVAL_MS));
    if (settledElsewhere) return null;
  }
  return null;
}

/**
 * Subscribe through Paddle's overlay, on this page: the same request Home's
 * Subscribe makes. `onSettled` gets the server's next page, or null to reload.
 */
export function useCheckout(
  onSettled: (destination: string | null) => void,
  customerEmail?: string | null
) {
  const { completed, openTransactionCheckout } = usePaddle("transaction");
  const [transactionId, setTransactionId] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  // The overlay reported this page's payment as complete.
  const confirming = completed && transactionId !== null;

  async function subscribe() {
    if (opening || confirming) return;
    setOpening(true);
    setFailed(false);
    try {
      const response = await postPrivateJson("/api/evermatter/billing/checkout", {});
      const checkoutUrl = typeof response.checkoutUrl === "string" ? response.checkoutUrl : "";
      const transaction = checkoutUrl ? new URL(checkoutUrl).searchParams.get("_ptxn") : null;
      if (!transaction) throw new Error("missing checkout transaction");
      setTransactionId(transaction);
      if (!(await openTransactionCheckout(transaction, customerEmail))) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setOpening(false);
    }
  }

  useEffect(() => {
    if (!confirming || !transactionId) return;
    let active = true;
    void settleCheckout(transactionId).then((destination) => {
      if (active) onSettled(destination);
    });
    return () => {
      active = false;
    };
  }, [confirming, transactionId, onSettled]);

  return { subscribe, opening, confirming, failed };
}

/** Paddle's billing portal: fix a failed payment, resume a paused subscription. */
export async function openBillingPortal(): Promise<boolean> {
  try {
    const response = await postPrivateJson("/api/evermatter/billing/portal", {});
    if (typeof response.portalUrl !== "string") return false;
    window.location.assign(response.portalUrl);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs when the browser shows this page again as it was left, from its back cache: a button that
 * led to Paddle would still wait for the page to go.
 */
export function useCameBack(run: () => void) {
  const again = useEffectEvent(run);
  useEffect(() => {
    const cameBack = (event: PageTransitionEvent) => {
      if (event.persisted) again();
    };
    window.addEventListener("pageshow", cameBack);
    return () => window.removeEventListener("pageshow", cameBack);
  }, []);
}

/** Leaves for Home, or for the part of it that `at` names. */
export function goHome(at?: string) {
  const home = appPagePathHere("/exomem/home");
  window.location.assign(at ? `${home}#${at}` : home);
}

/** What an ended, paused or suspended step offers: Home's export, or Home while it has none. */
export const exportMemoryAction = (exportOffered: boolean) => ({
  label: exportOffered ? breakCopy.export : breakCopy.home,
  onClick: () => goHome(exportOffered ? HOME_YOUR_DATA_ANCHOR : undefined),
});

/** Ends this browser's session, for "Switch account". */
export async function signOut(): Promise<boolean> {
  try {
    await postPrivateJson("/api/evermatter/access/logout", {});
    return true;
  } catch {
    return false;
  }
}
