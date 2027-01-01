"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import { Hero } from "../home/home-chrome";
import { HomeWeb } from "../home/home-web";
import { HomeFrame } from "../home/home-frame";
import home from "../home/home.module.css";
import { cardCopy, recoveryHomeCopy } from "./copy";
import { endRecoverySession, readFactors, refusalCode, type FactorsRead } from "./factor-api";
import { FactorFlow, type FactorTask } from "./factor-flow";
import { focusWhenFree } from "./focus";
import styles from "./factors.module.css";

/** Whether the server says that this session has ended. */
function sessionEnded(error: unknown): boolean {
  const code = refusalCode(error);
  return code === "RECOVERY_SESSION_INVALID" || code === "EXOMEM_SESSION_INVALID";
}

type Read =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "expired" }
  | { state: "ready"; factors: FactorsRead };

/**
 * Home for a recovery session (decision 7): adding a passkey or an authenticator app, and
 * sign-out. Nothing here reaches the vault. The first factor ends the recovery and gives this
 * browser an owner session; Home then asks for a new recovery code and the apps again.
 */
export function RecoveryHome({ statusPageUrl }: { statusPageUrl: string }) {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [task, setTask] = useState<FactorTask | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const factors = await readFactors();
      setRead({ state: "ready", factors });
      return factors.card;
    } catch (error) {
      const expired = sessionEnded(error);
      // A failed read keeps the card it had: an open dialog holds what the person just settled.
      setRead((current) => {
        if (expired) return { state: "expired" };
        return current.state === "ready" ? current : { state: "failed" };
      });
      return null;
    }
  }, []);
  useEffect(() => {
    let live = true;
    queueMicrotask(() => {
      if (live) void refresh();
    });
    return () => {
      live = false;
    };
  }, [refresh]);

  // An expiry or a retry replaces the control that held the focus (a dialog's field, "Try
  // again"), so the focus would fall to <body>: it moves to the view's first action. The first
  // read after the page loads moves nothing.
  const actions = useRef<HTMLDivElement>(null);
  const shown = useRef<Read["state"]>("loading");
  useEffect(() => {
    const before = shown.current;
    shown.current = read.state;
    if (before === "loading" || before === read.state) return;
    focusWhenFree(() => actions.current?.querySelector<HTMLElement>("button") ?? null);
  }, [read.state]);

  const toSignIn = () => window.location.replace(appPagePathHere("/exomem/sign-in"));
  async function signOut() {
    setSigningOut(true);
    setSignOutFailed(false);
    try {
      await endRecoverySession();
    } catch (error) {
      // An ended session is signed out too.
      if (!sessionEnded(error)) {
        setSigningOut(false);
        setSignOutFailed(true);
        return;
      }
    }
    toSignIn();
  }

  const factors = read.state === "ready" ? read.factors : null;
  const passkeys = factors?.passkeysOffered ?? false;
  return (
    <>
      <HomeWeb />
      <HomeFrame
        page={null}
        live={false}
        statusPageUrl={statusPageUrl}
        onSignOut={() => void signOut()}
        signingOut={signingOut}
      >
        <div
          ref={actions}
          className={home.notReady}
          aria-busy={read.state === "loading" || undefined}
        >
          <Hero
            headline={
              read.state === "expired" ? recoveryHomeCopy.expired : recoveryHomeCopy.headline
            }
            line={read.state === "expired" ? null : recoveryHomeCopy.line}
          />
          {read.state === "failed" ? (
            <Notice
              layout="row"
              action={
                <Button size="row" onClick={() => void refresh()}>
                  {cardCopy.retry}
                </Button>
              }
            >
              {cardCopy.readFailed}
            </Notice>
          ) : null}
          {signOutFailed ? (
            <div role="alert">
              <Notice attention>{recoveryHomeCopy.signOutFailed}</Notice>
            </div>
          ) : null}
          {read.state === "expired" ? (
            <div className={styles.recoveryActions}>
              <Button variant="primary" size="page" onClick={toSignIn}>
                {recoveryHomeCopy.signIn}
              </Button>
            </div>
          ) : null}
          {factors ? (
            <div className={styles.recoveryActions}>
              {passkeys ? (
                <>
                  <Button
                    variant="primary"
                    size="page"
                    onClick={() => setTask({ op: "add_passkey", kind: "passkey" })}
                  >
                    {recoveryHomeCopy.addPasskey}
                  </Button>
                  <Button
                    size="page"
                    onClick={() => setTask({ op: "add_passkey", kind: "security_key" })}
                  >
                    {recoveryHomeCopy.addSecurityKey}
                  </Button>
                </>
              ) : (
                <p className={home.panelNote}>{cardCopy.passkeysUnavailable}</p>
              )}
              <Button
                variant={passkeys ? "secondary" : "primary"}
                size="page"
                onClick={() => setTask({ op: "add_app" })}
              >
                {recoveryHomeCopy.addApp}
              </Button>
              <Button
                variant="ghost"
                size="page"
                working={signingOut}
                onClick={() => void signOut()}
              >
                {signingOut ? recoveryHomeCopy.signingOut : recoveryHomeCopy.signOut}
              </Button>
            </div>
          ) : null}
        </div>
      </HomeFrame>
      {task && factors ? (
        <FactorFlow
          task={task}
          card={factors.card}
          tenantId={factors.tenantId}
          email={null}
          passkeysOffered={passkeys}
          // A recovery session only adds a factor; removals, which the lock gates, are Home's.
          lockOn={false}
          onChanged={refresh}
          // The owner's Home reads the after-recovery notice from the server's card.
          onRecovered={() => window.location.replace(appPagePathHere("/exomem/home"))}
          onClose={() => setTask(null)}
          onSignedOut={() => setRead({ state: "expired" })}
        />
      ) : null}
    </>
  );
}
