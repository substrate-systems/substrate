"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import type { PasskeyView } from "@/lib/exomem-hosted/passkeys";
import { Section } from "../home/home-chrome";
import { dayMonth } from "../home/home-format";
import home from "../home/home.module.css";
import { signalAcceptedCredentials, signalUserDetails } from "./ceremony";
import { cardCopy, flowCopy, recommendationCopy, resetCardCopy } from "./copy";
import { lockCopy } from "../_lock/copy";
import {
  acknowledgeRecovery,
  allowSignInReset,
  dismissRecommendation,
  readFactors,
  refusalCode,
  type FactorsRead,
  type SecurityCard,
} from "./factor-api";
import { FactorFlow, ProofDialog, type FactorTask } from "./factor-flow";
import { focusAfterRender } from "./focus";
import {
  appCounts,
  everyPasskeyOnOneDevice,
  hasFactor,
  MAX_PASSKEYS,
  recommendationFor,
} from "./factor-logic";
import styles from "./factors.module.css";

type Read = { state: "loading" } | { state: "failed" } | { state: "ready"; factors: FactorsRead };

/** The id of the "Sign-in" section, which a link to Home can name. */
export const SIGN_IN_ANCHOR = "sign-in-protection";

/**
 * Home's sign-in protection: the recommendation over the page's notices, the "Sign-in" section
 * beside the plan, and the dialog of the change in progress. One read of the security card
 * (GET /api/evermatter/access/factors, one query) feeds all three. The server keeps "Not now"
 * and the after-recovery notice per account, so every device agrees.
 */
export function useHomeFactors({
  enabled,
  email,
  onSignedOut,
  onLockStale,
}: {
  /** An owner's Home: a reviewer account adds no factor. */
  enabled: boolean;
  email: string | null;
  onSignedOut: () => void;
  /** A removal under the lock ran an unlock, which can cancel a live request: reread the lock. */
  onLockStale: () => void;
}): {
  /** For Home's first page: the most urgent notice, `reset` before all others. */
  recommendation: ReactNode;
  /** A reset of the sign-in that waits, or its cancellation: the other pages show it too. */
  reset: ReactNode;
  section: ReactNode;
  /** What signs the owner in, for the row that opens the section; null while it is not known. */
  summary: string | null;
  dialog: ReactNode;
} {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [task, setTask] = useState<FactorTask | null>(null);
  // Hidden at once on a click; the server's answer, read again after it, keeps it hidden.
  const [hidden, setHidden] = useState<"recommendation" | "recovery" | null>(null);
  const [allowingReset, setAllowingReset] = useState(false);
  // Which card's check dialog is open: the waiting card's check cancels by trigger, the
  // cancelled card's check unlocks "Allow a reset again".
  const [resetCheckOpen, setResetCheckOpen] = useState<"cancel" | "allow" | null>(null);
  const [resetRefused, setResetRefused] = useState(false);
  const reading = useRef<Promise<SecurityCard | null> | null>(null);

  const refresh = useCallback(async (): Promise<SecurityCard | null> => {
    if (reading.current) return reading.current;
    const run = (async () => {
      try {
        const factors = await readFactors();
        setRead({ state: "ready", factors });
        return factors.card;
      } catch (error) {
        if (refusalCode(error) === "EXOMEM_SESSION_INVALID") onSignedOut();
        setRead((current) => (current.state === "ready" ? current : { state: "failed" }));
        return null;
      } finally {
        reading.current = null;
      }
    })();
    reading.current = run;
    return run;
  }, [onSignedOut]);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    queueMicrotask(() => {
      if (live) void refresh();
    });
    return () => {
      live = false;
    };
  }, [enabled, refresh]);

  // The provider hears the account's current name once per address: after an email change, and
  // on the first read, which heals a change another browser made.
  const signaledEmail = useRef<string | null>(null);
  useEffect(() => {
    const webauthn = read.state === "ready" ? read.factors.webauthn : null;
    if (!enabled || !email || !webauthn || signaledEmail.current === email) return;
    signaledEmail.current = email;
    signalUserDetails(webauthn.rpId, webauthn.userHandle, email);
  }, [enabled, email, read]);

  if (!enabled)
    return { recommendation: null, reset: null, section: null, summary: null, dialog: null };

  const factors = read.state === "ready" ? read.factors : null;
  const card = factors?.card ?? null;
  const open = (next: FactorTask) => setTask(next);

  const afterChange = async (outcome: "settled" | "open" = "settled") => {
    // A read that began before the change can miss it.
    await reading.current;
    const next = await refresh();
    // Tells the passkey provider which passkeys still sign in, once the route names them. The
    // provider can hide a passkey that the list lacks, so a save that may still land sends none.
    if (next && factors?.webauthn && outcome === "settled") {
      signalAcceptedCredentials(
        factors.webauthn.rpId,
        factors.webauthn.userHandle,
        next.passkeys.map((passkey) => passkey.credentialId)
      );
    }
    return next;
  };

  // The dialog hands the focus back to the button that opened it. A removal takes that button
  // away, so the focus would fall to <body>: it goes to the section's title instead.
  const closeTask = () => {
    if (factors?.lockOn && (task?.op === "remove_passkey" || task?.op === "remove_app")) {
      onLockStale();
    }
    setTask(null);
    keepFocus(() => document.getElementById(SIGN_IN_ANCHOR)?.querySelector("h2") ?? null);
  };

  // A refused or unanswered close shows the notice again, so its state stays the server's.
  const close = (which: "recommendation" | "recovery") => {
    setHidden(which);
    // "Not now" and "Done" remove their own notice: the focus goes to the page's heading.
    keepFocus(() => document.querySelector("main h1"));
    const call = which === "recommendation" ? dismissRecommendation() : acknowledgeRecovery();
    void call
      .then(() => refresh())
      .catch(() => undefined)
      .finally(() => setHidden(null));
  };

  const kind =
    card && factors
      ? recommendationFor(card, {
          factorsOn: factors.factorsOn,
          passkeysOffered: factors.passkeysOffered,
          dismissed: card.recommendationDismissedAt !== null || hidden === "recommendation",
        })
      : null;
  const recovery = card && hidden !== "recovery" ? card.recovery : null;
  // The reset's notices outrank the recovery and recommendation ones: a thief's wait is
  // running, or a cancel the owner did not make says the mailbox is shared.
  const allowReset = async () => {
    if (allowingReset) return;
    setAllowingReset(true);
    setResetRefused(false);
    try {
      await allowSignInReset();
      const next = await refresh();
      if (next && !next.reset) keepFocus(() => document.querySelector("main h1"));
    } catch {
      // A refused lift keeps the block — and says so; the next read still says blocked.
      setResetRefused(true);
    } finally {
      setAllowingReset(false);
    }
  };
  const resetNotice =
    card?.reset?.state === "waiting" ? (
      <Notice
        layout="row"
        attention
        action={
          <div className={home.noticeActions}>
            <Button size="row" variant="primary" onClick={() => setResetCheckOpen("cancel")}>
              {resetCardCopy.check}
            </Button>
          </div>
        }
      >
        {factors?.lockOn
          ? resetCardCopy.waitingLocked
          : resetCardCopy.waiting(dayMonth(card.reset.dueAt))}
        {resetRefused ? ` ${resetCardCopy.refused}` : null}
      </Notice>
    ) : card?.reset?.state === "cancelled" ? (
      <Notice
        layout="row"
        attention
        action={
          hasFactor(card) ? (
            <div className={home.noticeActions}>
              <Button
                size="row"
                variant="primary"
                working={allowingReset}
                onClick={() => setResetCheckOpen("allow")}
              >
                {allowingReset ? resetCardCopy.allowing : resetCardCopy.allow}
              </Button>
            </div>
          ) : undefined
        }
      >
        {resetCardCopy.cancelled(dayMonth(card.reset.requestedAt), card.reset.cancelReason)}{" "}
        {resetCardCopy.blocked(dayMonth(card.reset.blockedUntil))}
        {resetRefused ? ` ${resetCardCopy.refused}` : null}
      </Notice>
    ) : null;
  const recommendation =
    resetNotice ??
    (recovery && card?.session === "owner" ? (
      <Notice
        layout="row"
        attention
        action={
          <div className={home.noticeActions}>
            <Button size="row" onClick={() => open({ op: "replace_recovery" })}>
              {cardCopy.replaceCode}
            </Button>
            <Button size="row" variant="ghost" onClick={() => close("recovery")}>
              {flowCopy.done}
            </Button>
          </div>
        }
      >
        {cardCopy.recovered}
        {recovery.apps.length > 0
          ? ` ${cardCopy.recoveredApps(
              recovery.apps.map(
                (app) => app.name ?? cardCopy.unnamedApp(dayMonth(app.connectedAt))
              ),
              recovery.more
            )}`
          : null}
      </Notice>
    ) : kind ? (
      <Notice
        layout="row"
        action={
          <div className={home.noticeActions}>
            {kind !== "app" ? (
              <Button
                size="row"
                variant="primary"
                onClick={() => open({ op: "add_passkey", kind: "passkey" })}
              >
                {recommendationCopy.addPasskey}
              </Button>
            ) : null}
            {kind !== "passkey" ? (
              <Button
                size="row"
                variant={kind === "app" ? "primary" : "secondary"}
                onClick={() => open({ op: "add_app" })}
              >
                {recommendationCopy.addApp}
              </Button>
            ) : null}
            <Button size="row" variant="ghost" onClick={() => close("recommendation")}>
              {recommendationCopy.notNow}
            </Button>
          </div>
        }
      >
        {kind === "passkey"
          ? factors?.lockOn
            ? lockCopy.onlySignInFactorLoss
            : recommendationCopy.passkeyToo
          : kind === "app" && card && card.passkeys.length > 0
            ? factors?.lockOn
              ? lockCopy.onlySignInFactorLoss
              : recommendationCopy.appToo
            : recommendationCopy.mailbox}
      </Notice>
    ) : null);

  const section =
    read.state === "loading" ? null : read.state === "failed" ? (
      <Section id={SIGN_IN_ANCHOR} title={cardCopy.title}>
        <div className={home.row}>
          <div className={home.rowText}>
            <span className={home.rowMeta}>{cardCopy.readFailed}</span>
          </div>
          <Button
            size="row"
            onClick={() =>
              // A good read replaces this button: the focus goes to the section's title.
              void refresh().then(() =>
                keepFocus(
                  () => document.getElementById(SIGN_IN_ANCHOR)?.querySelector("h2") ?? null
                )
              )
            }
          >
            {cardCopy.retry}
          </Button>
        </div>
      </Section>
    ) : card && factors && (factors.factorsOn || hasFactor(card) || card.codeKeys.length > 0) ? (
      <SignInSection
        card={card}
        passkeysOffered={factors.passkeysOffered}
        resetAvailable={factors.resetAvailable}
        onOpen={open}
      />
    ) : null;

  const dialog =
    resetCheckOpen && card && factors ? (
      // The check needs no task: on the waiting card a passed factor cancels the reset in the
      // database, and the refresh reads the cancelled card; on the cancelled card the fresh
      // check is what "Allow a reset again" verifies.
      <ProofDialog
        need="factor_check"
        email={email}
        onProved={() => {
          const mode = resetCheckOpen;
          setResetCheckOpen(null);
          if (mode === "allow") {
            void allowReset();
          } else {
            void refresh();
          }
        }}
        onClose={() => setResetCheckOpen(null)}
        onSignedOut={onSignedOut}
      />
    ) : task && card && factors ? (
      <FactorFlow
        key={JSON.stringify(task.op)}
        task={task}
        card={card}
        tenantId={factors.tenantId}
        email={email}
        passkeysOffered={factors.passkeysOffered}
        lockOn={factors.lockOn}
        onChanged={afterChange}
        onRecovered={() => window.location.replace(appPagePathHere("/exomem/home"))}
        onClose={closeTask}
        onSignedOut={onSignedOut}
      />
    ) : null;

  return {
    recommendation,
    reset: resetNotice,
    section,
    summary: card && signInSummary(card),
    dialog,
  };
}

/** "Passkey, app", "2 passkeys", "Email code". */
function signInSummary(card: SecurityCard): string {
  const passkeys = card.passkeys.length;
  const app = appCounts(card);
  if (passkeys === 0) return app ? "App" : "Email code";
  return `${passkeys === 1 ? "Passkey" : `${passkeys} passkeys`}${app ? ", app" : ""}`;
}

/** After a render that removed the focused control, focuses `target` instead of <body>. */
const keepFocus = focusAfterRender;

function passkeyFacts(passkey: PasskeyView): string {
  const parts = [passkey.backedUp ? cardCopy.synced : cardCopy.deviceOnly];
  if (!passkey.userVerified) parts.push(cardCopy.afterEmail);
  return parts.join(" · ");
}

function passkeyDates(passkey: PasskeyView): string {
  return `${cardCopy.added(dayMonth(passkey.createdAt))} · ${
    passkey.lastUsedAt ? cardCopy.lastUsed(dayMonth(passkey.lastUsedAt)) : cardCopy.notUsed
  }`;
}

/** Home's "Sign-in" section (decision 12): passkeys, the authenticator app and the codes. */
function SignInSection({
  card,
  passkeysOffered,
  resetAvailable,
  onOpen,
}: {
  card: SecurityCard;
  passkeysOffered: boolean;
  resetAvailable: boolean;
  onOpen: (task: FactorTask) => void;
}) {
  const factor = hasFactor(card);
  const recoveryKey = card.codeKeys.find((key) => key.kind === "recovery") ?? null;
  const contactKey = card.codeKeys.find((key) => key.kind === "contact") ?? null;
  const app = card.authenticatorApp?.state === "unconfirmed" ? null : card.authenticatorApp;
  const roomForPasskey = card.passkeys.length < MAX_PASSKEYS;
  return (
    <Section id={SIGN_IN_ANCHOR} title={cardCopy.title}>
      {!factor ? (
        <p className={styles.warning}>
          {resetAvailable ? resetCardCopy.lossWarningReset : cardCopy.lossWarning}
        </p>
      ) : null}
      <div className={home.row}>
        <div className={home.rowText}>
          <span className={home.rowTitle}>{cardCopy.passkeys}</span>
          <span className={home.rowMeta}>
            {card.passkeys.length === 0
              ? cardCopy.noPasskeys
              : cardCopy.passkeyCount(card.passkeys.length, MAX_PASSKEYS)}
          </span>
        </div>
        {passkeysOffered && roomForPasskey ? (
          <Button
            size="row"
            variant={factor ? "secondary" : "primary"}
            aria-label={cardCopy.addPasskey}
            onClick={() => onOpen({ op: "add_passkey", kind: "passkey" })}
          >
            {cardCopy.add}
          </Button>
        ) : null}
      </div>
      {card.passkeys.length > 0 ? (
        <ul className={styles.list} aria-label={cardCopy.passkeys}>
          {card.passkeys.map((passkey) => (
            <li key={passkey.id} className={styles.passkeyRow}>
              <div className={styles.text}>
                <span className={styles.name}>{passkey.name}</span>
                <span className={styles.facts}>{passkeyFacts(passkey)}</span>
                <span className={styles.facts}>{passkeyDates(passkey)}</span>
              </div>
              <div className={styles.actions}>
                <Button
                  size="row"
                  aria-label={`${cardCopy.rename} ${passkey.name}`}
                  onClick={() => onOpen({ op: "rename_passkey", passkey })}
                >
                  {cardCopy.rename}
                </Button>
                <Button
                  size="row"
                  variant="quiet"
                  aria-label={`${cardCopy.remove} ${passkey.name}`}
                  onClick={() => onOpen({ op: "remove_passkey", passkey })}
                >
                  {cardCopy.remove}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {passkeysOffered ? (
        roomForPasskey ? (
          <div className={styles.adds}>
            <Button
              size="row"
              variant="ghost"
              onClick={() => onOpen({ op: "add_passkey", kind: "security_key" })}
            >
              {cardCopy.addSecurityKey}
            </Button>
          </div>
        ) : null
      ) : (
        <p className={styles.line}>{cardCopy.passkeysUnavailable}</p>
      )}
      {everyPasskeyOnOneDevice(card) ? (
        <p className={styles.line}>{cardCopy.deviceOnlyHint}</p>
      ) : null}
      <div className={home.row}>
        <div className={home.rowText}>
          <span className={home.rowTitle}>{cardCopy.app}</span>
          <span className={home.rowMeta}>
            {app === null
              ? cardCopy.appNone
              : app.state === "locked"
                ? cardCopy.appLocked
                : cardCopy.added(dayMonth(app.confirmedAt ?? app.createdAt))}
          </span>
        </div>
        {app === null ? (
          <Button
            size="row"
            aria-label={cardCopy.addAppName}
            onClick={() => onOpen({ op: "add_app" })}
          >
            {cardCopy.add}
          </Button>
        ) : (
          <Button
            size="row"
            variant="quiet"
            aria-label={cardCopy.removeAppName}
            onClick={() => onOpen({ op: "remove_app" })}
          >
            {cardCopy.remove}
          </Button>
        )}
      </div>
      {recoveryKey ? (
        <div className={home.row}>
          <div className={home.rowText}>
            <span className={home.rowTitle}>{cardCopy.recoveryCode}</span>
            <span className={home.rowMeta}>
              {cardCopy.codeSaved(dayMonth(recoveryKey.createdAt))}
            </span>
          </div>
          <Button
            size="row"
            aria-label={cardCopy.replaceCode}
            onClick={() => onOpen({ op: "replace_recovery" })}
          >
            {cardCopy.replace}
          </Button>
        </div>
      ) : null}
      {recoveryKey ? (
        <div className={home.row}>
          <div className={home.rowText}>
            <span className={home.rowTitle}>{cardCopy.contactCode}</span>
            <span className={home.rowMeta}>
              {contactKey
                ? cardCopy.codeSaved(dayMonth(contactKey.createdAt))
                : cardCopy.contactNone}
            </span>
          </div>
          {contactKey ? (
            <Button
              size="row"
              variant="quiet"
              aria-label={cardCopy.removeContactName}
              onClick={() => onOpen({ op: "remove_contact", codeKeyId: contactKey.id })}
            >
              {cardCopy.remove}
            </Button>
          ) : (
            <Button
              size="row"
              aria-label={cardCopy.addContactName}
              onClick={() => onOpen({ op: "add_contact" })}
            >
              {cardCopy.add}
            </Button>
          )}
        </div>
      ) : null}
    </Section>
  );
}
