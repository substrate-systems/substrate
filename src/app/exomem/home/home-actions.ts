"use client";

import { useState } from "react";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import {
  billingDestination,
  disconnectApp,
  dismissWhatsNew,
  type HomeApp,
  type LevelContext,
  type LevelKey,
  requestDeletion,
  setAppContext,
  SignedOutError,
  signOutEverywhere,
  writeLevel,
} from "./home-api";
import type { DeleteStep } from "./home-dialogs";
import type { BillingControl, useHomeReads } from "./home-reads";
import { deletionLinkMinutes, leftoversOf, levelRefusalText, whatsNewView } from "./home-view";

/**
 * What the owner starts from any page of Home. It lives over the pages, so a change of page
 * neither ends a request nor loses its answer.
 */
export function useHomeActions(reads: ReturnType<typeof useHomeReads>, goToSignIn: () => void) {
  const {
    apps,
    clock,
    isCurrent,
    setApps,
    setDisconnected,
    setFailedBillingControl,
    setLevels,
    setWhatsNew,
    whatsNew,
  } = reads;
  const [levelPending, setLevelPending] = useState<LevelContext | null>(null);
  const [levelMessage, setLevelMessage] = useState<string | null>(null);
  const [billingBusy, setBillingBusy] = useState(false);
  const [deleteStep, setDeleteStep] = useState<DeleteStep | null>(null);
  const [deleteMinutes, setDeleteMinutes] = useState<number | null>(null);
  const [referenceCopied, setReferenceCopied] = useState(false);
  const [newsOpen, setNewsOpen] = useState(false);
  const [newsBusy, setNewsBusy] = useState(false);
  const [newsFailed, setNewsFailed] = useState(false);
  /** What the owner has read here: it stays open to them until the page goes. */
  const [readNews, setReadNews] = useState<ReturnType<typeof whatsNewView>>(null);

  const served = whatsNewView(whatsNew, clock);
  const unread = served !== null && served.version !== readNews?.version;
  const news = unread ? served : readNews;

  async function onNewsRead(version: string) {
    setNewsBusy(true);
    setNewsFailed(false);
    try {
      if (await dismissWhatsNew(version)) {
        setReadNews(news);
        setNewsOpen(false);
        setWhatsNew({ state: "live", version, releases: [] });
      } else setNewsFailed(true);
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else setNewsFailed(true);
    } finally {
      if (isCurrent()) setNewsBusy(false);
    }
  }

  async function onBilling(kind: "portal" | "checkout", control: BillingControl) {
    setFailedBillingControl(null);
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
      setFailedBillingControl(control);
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else setFailedBillingControl(control);
    } finally {
      if (isCurrent()) setBillingBusy(false);
    }
  }

  async function onDisconnect(app: HomeApp): Promise<boolean> {
    try {
      const result = await disconnectApp(app.id);
      if (result === "failed") return false;
      setDisconnected((current) => new Set(current).add(app.id));
      // Nothing was signed in there, so nobody waits for these. One that fails shows up in the list
      // and can be disconnected.
      void Promise.allSettled(leftoversOf(app, apps ?? []).map(({ id }) => disconnectApp(id)));
      return true;
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      return false;
    }
  }

  /** True when Home leaves for the sign-in page: after the sign-out, or when this session ended. */
  async function onSignOutEverywhere(): Promise<boolean> {
    try {
      if (!(await signOutEverywhere())) return false;
    } catch (error) {
      if (!(error instanceof SignedOutError)) return false;
    }
    goToSignIn();
    return true;
  }

  async function onContext(app: HomeApp, context: LevelContext): Promise<boolean> {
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

  return {
    levelPending,
    levelMessage,
    onLevel,
    onContext,
    onDisconnect,
    onSignOutEverywhere,
    billingBusy,
    onBilling,
    deletion: {
      step: deleteStep,
      linkMinutes: deleteMinutes,
      ask: () => setDeleteStep("ask"),
      onSend: () => void onSendDeletion(),
      onClose: () => setDeleteStep(null),
    },
    referenceCopied,
    copyReference,
    news: news && {
      view: news,
      unread,
      open: newsOpen,
      working: newsBusy,
      failed: newsFailed,
      onOpen: () => setNewsOpen(true),
      onClose: () => setNewsOpen(false),
      onRead: () => void onNewsRead(news.version),
    },
  };
}
