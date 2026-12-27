"use client";

import { productHref } from "@/lib/exomem/product-href";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import {
  appPagePathHere,
  friendlyHostedError,
  HostedBrowserError,
  csrfCookie,
  takeFragmentToken,
} from "@/lib/exomem-hosted/hosted-browser";
import { lostReply, postLockChange } from "../_lock/lock-request";
import { readStatus, SignedOutError } from "../home/home-api";
import { lockCopy } from "../_lock/copy";
import { readLockedCell, type LockStatus } from "../_lock/lock-api";
import type { LockedCellProof, LockedCellRefusal } from "../_lock/locked-cell";
import { JourneyPage } from "../_journey/JourneyPage";
import {
  FactsCard,
  StepActions,
  StepHeading,
  StepLink,
  StepNote,
  StepNotice,
} from "../_journey/parts";

const LockedCellGate = dynamic(() =>
  import("../_lock/locked-cell").then((module) => module.LockedCellGate)
);

type State = "checking" | "ready" | "deleting" | "pending" | "signed-out" | "error";

const TITLE = "Delete your Evermatter?";
const LINK_SPENT = "This deletion link is incomplete or has expired.";
const SIGN_IN_FIRST = "Sign in to Evermatter on this device, then request a fresh deletion email.";

// The page the deletion email opens: what is removed and what is kept, and one confirmation.
export default function DeleteClient() {
  const startedRef = useRef(false);
  const tokenRef = useRef<string | null>(null);
  const [state, setState] = useState<State>("checking");
  const [message, setMessage] = useState("");
  // A locked cell's deletion waits on the unlock gate, which signs for this account's cell.
  const [gate, setGate] = useState<LockStatus | null>(null);
  const replyLost = useRef(false);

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
        setMessage(LINK_SPENT);
        setState("error");
      }
    });
  }, []);

  function signInEnded() {
    setGate(null);
    // After a lost reply, the deletion itself may have ended the sign-in.
    if (replyLost.current) {
      tokenRef.current = null;
      setState("signed-out");
    } else {
      setMessage(SIGN_IN_FIRST);
      setState("error");
    }
  }

  async function sendDeletion(lock: LockedCellProof) {
    const csrf = csrfCookie();
    try {
      // Deletion can make several consecutive calls to the billing provider.
      await postLockChange(
        "/api/evermatter/deletion/confirm",
        { token: tokenRef.current, ...lock },
        60_000
      );
    } catch (error) {
      if (lostReply(error)) {
        replyLost.current = true;
        // Deletion revokes the session, but a sign-in can also end for other reasons.
        if (csrfCookie() === csrf)
          void readStatus().catch((reason) => {
            if (reason instanceof SignedOutError && csrfCookie() === csrf) signInEnded();
          });
      }
      throw error;
    }
  }

  async function confirm() {
    if (!tokenRef.current || state !== "ready") return;
    setState("deleting");
    setMessage("");
    const lock = await readLockedCell();
    if (lock.kind === "unknown") {
      if (lock.signedOut) return signInEnded();
      setMessage(lockCopy.lockUnreadable);
      setState("ready");
      return;
    }
    if (lock.kind === "locked") {
      setGate(lock.status);
      setState("ready");
      return;
    }
    try {
      await sendDeletion(null);
      tokenRef.current = null;
      setState("pending");
    } catch (error) {
      if (error instanceof HostedBrowserError && error.status === 401) return signInEnded();
      setMessage(lostReply(error) ? lockCopy.lostReply : friendlyHostedError(error));
      setState("error");
    }
  }

  // A refusal rolls the confirmation back, so the gate can retry with the same token.
  async function runLockedDelete(lock: LockedCellProof): Promise<LockedCellRefusal> {
    try {
      await sendDeletion(lock);
      tokenRef.current = null;
      setGate(null);
      setState("pending");
      return null;
    } catch (error) {
      if (error instanceof HostedBrowserError && error.status === 401) {
        if (replyLost.current) signInEnded();
        return { code: null, text: SIGN_IN_FIRST };
      }
      return {
        code: error instanceof HostedBrowserError ? error.code : null,
        text: lostReply(error) ? lockCopy.lostReply : friendlyHostedError(error),
      };
    }
  }

  const deleting = state === "deleting";
  return (
    <>
      <JourneyPage
        kind="stop"
        stepKey={
          state === "pending" || state === "signed-out" || state === "error" ? state : "confirm"
        }
        // An answer to the person's press takes the focus that the pressed button had.
        focusHeading={
          state === "pending" ||
          state === "signed-out" ||
          (state === "error" && message !== LINK_SPENT)
        }
      >
        {state === "pending" ? (
          <>
            <StepHeading title="Deletion is in progress" />
            <FactsCard
              facts={[
                [
                  "Closed",
                  "Access, while the vault, its backups and exports, storage, and encryption keys are verified as removed",
                ],
                ["Kept", "Your shared Substrate identity and any other product"],
              ]}
            />
          </>
        ) : state === "signed-out" ? (
          <>
            <StepHeading title="Check whether deletion started" />
            <StepNotice attention announce>
              Your sign-in has ended. Deletion may have started. If it has, we email you when it is
              finished.
            </StepNotice>
            <StepLink href={productHref("/exomem/sign-in")}>Sign in again to check</StepLink>
          </>
        ) : state === "error" ? (
          <>
            <StepHeading title={TITLE} />
            <StepNotice attention announce>
              {message}
            </StepNotice>
            {message === LINK_SPENT ? <StepNote>{SIGN_IN_FIRST}</StepNote> : null}
            <StepActions
              primary={{
                label: "Go to Home",
                onClick: () => window.location.assign(appPagePathHere("/exomem/home")),
              }}
            />
          </>
        ) : (
          <>
            <StepHeading title={TITLE} />
            <FactsCard
              facts={[
                ["Removed", "Your Cloud memory vault, its files, exports, and encryption keys"],
                ["Kept", "Your shared Substrate identity and unrelated products"],
              ]}
            />
            <StepNotice attention announce visible={message !== ""}>
              {message}
            </StepNotice>
            <StepActions
              primary={{
                label: deleting ? "Starting deletion…" : "Permanently delete my Evermatter",
                working: deleting,
                disabled: state === "checking",
                onClick: () => void confirm(),
              }}
            />
            <StepLink href={productHref("/exomem/home")}>Keep my Evermatter</StepLink>
            <StepNote announce={state === "checking"}>
              {state === "checking"
                ? "Checking this one-time confirmation…"
                : "There is no undo after you confirm."}
            </StepNote>
          </>
        )}
      </JourneyPage>
      {gate ? (
        // The dialog takes Evermatter's colours and focus ring from this class.
        <div className="brand-evermatter">
          <LockedCellGate
            status={gate}
            operation="deleteLockedCell"
            arguments={{}}
            email={null}
            run={runLockedDelete}
            onClose={() => setGate(null)}
            onSignedOut={signInEnded}
          />
        </div>
      ) : null}
    </>
  );
}
