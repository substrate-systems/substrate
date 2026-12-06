"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Button } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import type { PasskeyView } from "@/lib/exomem-hosted/passkeys";
import { Section } from "../home/home-chrome";
import { dayMonth } from "../home/home-format";
import home from "../home/home.module.css";
import { signalAcceptedCredentials } from "./ceremony";
import { cardCopy, recommendationCopy } from "./copy";
import { readFactors, refusalCode, type FactorsRead, type SecurityCard } from "./factor-api";
import { FactorFlow, type FactorTask } from "./factor-flow";
import {
  everyPasskeyOnOneDevice,
  hasFactor,
  MAX_PASSKEYS,
  recommendationFor,
} from "./factor-logic";
import styles from "./factors.module.css";

type Read = { state: "loading" } | { state: "failed" } | { state: "ready"; factors: FactorsRead };

// The browser keeps "Not now" and a finished recovery per account. The server keeps neither
// yet, so another browser shows the recommendation once more (reported against task 7.3).
const DISMISSED_KEY = (tenantId: string) => `exomem-factor-recommendation-dismissed:${tenantId}`;
export const RECOVERED_KEY = (tenantId: string) => `exomem-recovered:${tenantId}`;

// This tab's own writes, which the storage event (other tabs only) does not report.
const storeListeners = new Set<() => void>();

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    storeListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function stored(key: string | null): string | null {
  if (!key) return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string | null, value: string | null): void {
  if (!key) return;
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* A blocked storage only means the notice may show again. */
  }
  storeListeners.forEach((listener) => listener());
}

/** Whether the browser keeps `key`; "kept" in the server render, so nothing flashes before hydration. */
function useStored(key: string | null): boolean {
  return useSyncExternalStore(
    subscribeStore,
    () => stored(key) !== null,
    () => true
  );
}

/**
 * Home's sign-in protection: the recommendation over the page's notices, the "Sign-in" section
 * beside the plan, and the dialog of the change in progress. One read of the security card
 * (GET /api/exomem/access/factors, one query) feeds all three.
 */
export function useHomeFactors({
  enabled,
  tenantId,
  email,
  onSignedOut,
}: {
  /** An owner's Home: a reviewer account adds no factor. */
  enabled: boolean;
  tenantId: string | null;
  email: string | null;
  onSignedOut: () => void;
}): { recommendation: ReactNode; section: ReactNode; dialog: ReactNode } {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [task, setTask] = useState<FactorTask | null>(null);
  const dismissedKey = tenantId ? DISMISSED_KEY(tenantId) : null;
  const recoveredKey = tenantId ? RECOVERED_KEY(tenantId) : null;
  // Without the account's ID the browser cannot keep "Not now", so the recommendation waits.
  const dismissed = useStored(dismissedKey) || !dismissedKey;
  const recovered = useStored(recoveredKey) && recoveredKey !== null;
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

  if (!enabled) return { recommendation: null, section: null, dialog: null };

  const factors = read.state === "ready" ? read.factors : null;
  const card = factors?.card ?? null;
  const open = (next: FactorTask) => setTask(next);

  const afterChange = async () => {
    const next = await refresh();
    // Tells the passkey provider which passkeys still sign in, once the route names them.
    if (next && factors?.webauthn) {
      signalAcceptedCredentials(
        factors.webauthn.rpId,
        factors.webauthn.userHandle,
        next.passkeys.map((passkey) => passkey.credentialId)
      );
    }
    return next;
  };

  const kind =
    card && factors
      ? recommendationFor(card, {
          factorsOn: factors.factorsOn,
          passkeysOffered: factors.passkeysOffered,
          dismissed,
        })
      : null;
  const recommendation =
    card && recovered && card.session === "owner" ? (
      <Notice
        layout="row"
        attention
        action={
          <div className={home.noticeActions}>
            <Button size="detail" onClick={() => open({ op: "replace_recovery" })}>
              {cardCopy.replaceCode}
            </Button>
            <Button size="detail" variant="ghost" onClick={() => store(recoveredKey, null)}>
              {recommendationCopy.notNow}
            </Button>
          </div>
        }
      >
        {cardCopy.recovered}
      </Notice>
    ) : kind ? (
      <Notice
        layout="row"
        action={
          <div className={home.noticeActions}>
            {kind !== "app" ? (
              <Button
                size="detail"
                variant="primary"
                onClick={() => open({ op: "add_passkey", kind: "passkey" })}
              >
                {recommendationCopy.addPasskey}
              </Button>
            ) : null}
            {kind !== "passkey" ? (
              <Button
                size="detail"
                variant={kind === "app" ? "primary" : "secondary"}
                onClick={() => open({ op: "add_app" })}
              >
                {recommendationCopy.addApp}
              </Button>
            ) : null}
            <Button
              size="detail"
              variant="ghost"
              onClick={() => store(dismissedKey, new Date().toISOString())}
            >
              {recommendationCopy.notNow}
            </Button>
          </div>
        }
      >
        {kind === "passkey"
          ? recommendationCopy.passkeyToo
          : kind === "app" && card && card.passkeys.length > 0
            ? recommendationCopy.appToo
            : recommendationCopy.mailbox}
      </Notice>
    ) : null;

  const section =
    read.state === "loading" ? null : read.state === "failed" ? (
      <Section title={cardCopy.title}>
        <div className={home.row}>
          <div className={home.rowText}>
            <span className={home.rowMeta}>{cardCopy.readFailed}</span>
          </div>
          <Button size="detail" onClick={() => void refresh()}>
            {cardCopy.retry}
          </Button>
        </div>
      </Section>
    ) : card && factors && (factors.factorsOn || hasFactor(card) || card.codeKeys.length > 0) ? (
      <SignInSection card={card} passkeysOffered={factors.passkeysOffered} onOpen={open} />
    ) : null;

  const dialog =
    task && card && factors ? (
      <FactorFlow
        key={JSON.stringify(task.op)}
        task={task}
        card={card}
        tenantId={tenantId}
        email={email}
        passkeysOffered={factors.passkeysOffered}
        onChanged={afterChange}
        onRecovered={() => window.location.replace(appPagePathHere("/exomem/home"))}
        onClose={() => {
          setTask(null);
          if (task.op === "replace_recovery") {
            const before = card.codeKeys.find((key) => key.kind === "recovery")?.id;
            void refresh().then((next) => {
              // A replaced recovery code ends the after-recovery notice.
              if (next && next.codeKeys.find((key) => key.kind === "recovery")?.id !== before)
                store(recoveredKey, null);
            });
          }
        }}
        onSignedOut={onSignedOut}
      />
    ) : null;

  return { recommendation, section, dialog };
}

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
export function SignInSection({
  card,
  passkeysOffered,
  onOpen,
}: {
  card: SecurityCard;
  passkeysOffered: boolean;
  onOpen: (task: FactorTask) => void;
}) {
  const factor = hasFactor(card);
  const recoveryKey = card.codeKeys.find((key) => key.kind === "recovery") ?? null;
  const contactKey = card.codeKeys.find((key) => key.kind === "contact") ?? null;
  const app = card.authenticatorApp?.state === "unconfirmed" ? null : card.authenticatorApp;
  const roomForPasskey = card.passkeys.length < MAX_PASSKEYS;
  return (
    <Section title={cardCopy.title}>
      {!factor ? <p className={styles.warning}>{cardCopy.lossWarning}</p> : null}
      <div className={home.row}>
        <div className={home.rowText}>
          <span className={home.rowTitle}>{cardCopy.passkeys}</span>
          <span className={home.rowMeta}>
            {card.passkeys.length === 0
              ? cardCopy.noPasskeys
              : cardCopy.passkeyCount(card.passkeys.length, MAX_PASSKEYS)}
          </span>
        </div>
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
                  size="detail"
                  aria-label={`${cardCopy.rename} ${passkey.name}`}
                  onClick={() => onOpen({ op: "rename_passkey", passkey })}
                >
                  {cardCopy.rename}
                </Button>
                <Button
                  size="detail"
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
              size="detail"
              variant={factor ? "secondary" : "primary"}
              onClick={() => onOpen({ op: "add_passkey", kind: "passkey" })}
            >
              {cardCopy.addPasskey}
            </Button>
            <Button
              size="detail"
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
            size="detail"
            aria-label={cardCopy.addAppName}
            onClick={() => onOpen({ op: "add_app" })}
          >
            {cardCopy.add}
          </Button>
        ) : (
          <Button
            size="detail"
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
            size="detail"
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
              size="detail"
              variant="quiet"
              aria-label={cardCopy.removeContactName}
              onClick={() => onOpen({ op: "remove_contact", codeKeyId: contactKey.id })}
            >
              {cardCopy.remove}
            </Button>
          ) : (
            <Button
              size="detail"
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
