"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Notice } from "@/components/exomem/Notice";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import { HomeHeader, HomeWeb, StatusBlock } from "../home/home-chrome";
import home from "../home/home.module.css";
import { cardCopy, recoveryHomeCopy } from "./copy";
import { endRecoverySession, readFactors, refusalCode, type FactorsRead } from "./factor-api";
import { FactorFlow, type FactorTask } from "./factor-flow";
import { RECOVERED_KEY } from "./home-factors";
import styles from "./factors.module.css";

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
export function RecoveryHome({ tenantId }: { tenantId: string | null }) {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [task, setTask] = useState<FactorTask | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const factors = await readFactors();
      setRead({ state: "ready", factors });
      return factors.card;
    } catch (error) {
      setRead(
        refusalCode(error) === "RECOVERY_SESSION_INVALID" ||
          refusalCode(error) === "EXOMEM_SESSION_INVALID"
          ? { state: "expired" }
          : { state: "failed" }
      );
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

  const toSignIn = () => window.location.replace(appPagePathHere("/exomem/sign-in"));
  async function signOut() {
    setSigningOut(true);
    try {
      await endRecoverySession();
    } catch {
      /* An ended session is signed out too; sign-in shows the form either way. */
    }
    toSignIn();
  }

  const factors = read.state === "ready" ? read.factors : null;
  const passkeys = factors?.passkeysOffered ?? false;
  return (
    <>
      <HomeWeb live={false} />
      <HomeHeader
        email={null}
        onSignOut={() => void signOut()}
        signingOut={signingOut}
        live={false}
      />
      <div className={home.column} aria-busy={read.state === "loading" || undefined}>
        <StatusBlock
          live={false}
          headline={read.state === "expired" ? recoveryHomeCopy.expired : recoveryHomeCopy.headline}
          statusLine={read.state === "expired" ? null : recoveryHomeCopy.line}
          liveLine={null}
        />
        {read.state === "failed" ? (
          <Notice
            layout="row"
            action={
              <Button size="detail" onClick={() => void refresh()}>
                {cardCopy.retry}
              </Button>
            }
          >
            {cardCopy.readFailed}
          </Notice>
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
            <Button variant="ghost" size="page" working={signingOut} onClick={() => void signOut()}>
              {signingOut ? recoveryHomeCopy.signingOut : recoveryHomeCopy.signOut}
            </Button>
          </div>
        ) : null}
      </div>
      {task && factors ? (
        <FactorFlow
          task={task}
          card={factors.card}
          tenantId={tenantId}
          email={null}
          passkeysOffered={passkeys}
          onChanged={refresh}
          onRecovered={() => {
            try {
              if (tenantId)
                window.localStorage.setItem(RECOVERED_KEY(tenantId), new Date().toISOString());
            } catch {
              /* Without storage Home cannot remind; the recovery email still asks. */
            }
            window.location.replace(appPagePathHere("/exomem/home"));
          }}
          onClose={() => setTask(null)}
          onSignedOut={() => setRead({ state: "expired" })}
        />
      ) : null}
    </>
  );
}
