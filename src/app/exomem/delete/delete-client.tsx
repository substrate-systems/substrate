"use client";

import { productHref } from "@/lib/exomem/product-href";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { ThemeToggle } from "@/components/exomem/ThemeToggle";
import { Wordmark } from "@/components/exomem/Wordmark";
import {
  friendlyHostedError,
  HostedBrowserError,
  postPrivateJson,
  takeFragmentToken,
} from "@/lib/exomem-hosted/hosted-browser";
import { lockCopy } from "../_lock/copy";
import { readLockedCell, type LockStatus } from "../_lock/lock-api";
import type { LockedCellProof, LockedCellRefusal } from "../_lock/locked-cell";
import home from "../home/home.module.css";
import styles from "./delete.module.css";
import { SourceOffer } from "@/components/exomem/SourceOffer";

const LockedCellGate = dynamic(() =>
  import("../_lock/locked-cell").then((module) => module.LockedCellGate)
);

type State = "checking" | "ready" | "deleting" | "pending" | "error";

const SIGN_IN_FIRST = "Sign in to Evermatter on this device, then request a fresh deletion email.";

// The page the deletion email opens (Home fixes board, row 3): Home's frame under the
// deletion email's "gone" band, so the page and the email look alike, what is removed and what is kept as two labelled rows, and the same
// one-time confirmation.
export default function DeleteClient() {
  const startedRef = useRef(false);
  const tokenRef = useRef<string | null>(null);
  const [state, setState] = useState<State>("checking");
  const [message, setMessage] = useState("");
  // A locked cell's deletion waits on the unlock gate, which signs for this account's cell.
  const [gate, setGate] = useState<LockStatus | null>(null);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    // The link carries its one-time token in the fragment; read it once, then clear it.
    const token = takeFragmentToken();
    tokenRef.current = token;
    queueMicrotask(() => {
      if (token) {
        setState("ready");
      } else {
        setMessage("This deletion link is incomplete or has expired.");
        setState("error");
      }
    });
  }, []);

  async function confirm() {
    if (!tokenRef.current || state !== "ready") return;
    setState("deleting");
    setMessage("");
    const lock = await readLockedCell();
    if (lock.kind === "unknown") {
      setMessage(lock.signedOut ? SIGN_IN_FIRST : lockCopy.lockUnreadable);
      setState(lock.signedOut ? "error" : "ready");
      return;
    }
    if (lock.kind === "locked") {
      setGate(lock.status);
      setState("ready");
      return;
    }
    try {
      await postPrivateJson("/api/evermatter/deletion/confirm", { token: tokenRef.current });
      tokenRef.current = null;
      setState("pending");
    } catch (error) {
      setMessage(
        error instanceof HostedBrowserError && error.status === 401
          ? SIGN_IN_FIRST
          : friendlyHostedError(error)
      );
      setState("error");
    }
  }

  // A refusal rolls the confirmation back, so the gate can retry with the same token.
  async function runLockedDelete(lock: LockedCellProof): Promise<LockedCellRefusal> {
    try {
      await postPrivateJson("/api/evermatter/deletion/confirm", {
        token: tokenRef.current,
        ...lock,
      });
      tokenRef.current = null;
      setGate(null);
      setState("pending");
      return null;
    } catch (error) {
      if (error instanceof HostedBrowserError && error.status === 401) {
        return { code: null, text: SIGN_IN_FIRST };
      }
      return {
        code: error instanceof HostedBrowserError ? error.code : null,
        text: friendlyHostedError(error),
      };
    }
  }

  return (
    <>
      <div className={styles.band} aria-hidden="true" />
      <header className={`${home.header} ${home.homeHeader}`}>
        <span className={home.wordmark}>
          <Wordmark />
        </span>
        <span className={home.headerEnd}>
          <ThemeToggle align="end" />
        </span>
      </header>
      <section className={`${home.column} ${styles.column}`} aria-labelledby="delete-title">
        <span className={styles.label}>Permanent action</span>
        <h1 className={home.headline} id="delete-title">
          Delete your Evermatter?
        </h1>
        {state === "pending" ? (
          <div role="status">
            <dl className={`${home.panel} ${styles.facts}`}>
              <div className={styles.fact}>
                <dt>Now</dt>
                <dd>
                  Deletion is in progress. Access is closed while the vault, its backups and
                  exports, storage, and encryption keys are verified as removed.
                </dd>
              </div>
              <div className={styles.fact}>
                <dt>Kept</dt>
                <dd>Your shared Substrate identity and any other product remain untouched.</dd>
              </div>
            </dl>
          </div>
        ) : (
          <>
            <dl className={`${home.panel} ${styles.facts}`}>
              <div className={styles.fact}>
                <dt>Removed</dt>
                <dd>Your Cloud memory vault, its files, exports, and encryption keys</dd>
              </div>
              <div className={styles.fact}>
                <dt>Kept</dt>
                <dd>Your shared Substrate identity and unrelated products</dd>
              </div>
            </dl>
            <div className={styles.actions}>
              <Button
                variant="primary"
                size="page"
                working={state === "deleting"}
                disabled={state !== "ready" && state !== "deleting"}
                onClick={() => void confirm()}
              >
                {state === "deleting" ? "Starting deletion…" : "Permanently delete my Evermatter"}
              </Button>
              <a className={styles.keep} href={productHref("/exomem/home")}>
                Keep my Evermatter
              </a>
            </div>
            <p className={styles.status} role={message ? "alert" : undefined} aria-live="polite">
              {state === "checking"
                ? "Checking this one-time confirmation…"
                : message || "There is no undo after you confirm."}
            </p>
          </>
        )}
        {gate ? (
          <LockedCellGate
            status={gate}
            operation="deleteLockedCell"
            arguments={{}}
            email={null}
            run={runLockedDelete}
            onClose={() => setGate(null)}
            onSignedOut={() => {
              setGate(null);
              setMessage(SIGN_IN_FIRST);
              setState("error");
            }}
          />
        ) : null}
      </section>
      <SourceOffer align="center" />
    </>
  );
}
