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

type State = "checking" | "ready" | "deleting" | "pending" | "signed-out" | "unread" | "error";

const TITLE = "Delete your Evermatter?";
const LINK_SPENT = "This deletion link is incomplete or has expired.";
const NOT_STARTED =
  "Deletion hasn’t started yet, but it still may. If it does, we email you when it is finished.";
const SIGN_IN_FIRST = "Sign in to Evermatter on this device, then request a fresh deletion email.";

// A wrong authenticator code answers 401 too, so the code decides and not the status.
const sessionEnded = (error: unknown) =>
  error instanceof HostedBrowserError && error.code === "EXOMEM_SESSION_INVALID";
const linkSpent = (error: unknown) =>
  error instanceof HostedBrowserError && error.code === "ACCESS_TOKEN_INVALID";

// The page the deletion email opens: what is removed and what is kept, and one confirmation.
export default function DeleteClient() {
  const startedRef = useRef(false);
  const tokenRef = useRef<string | null>(null);
  const [state, setState] = useState<State>("checking");
  const [message, setMessage] = useState("");
  // A locked cell's deletion waits on the unlock gate, which signs for this account's cell.
  const [gate, setGate] = useState<LockStatus | null>(null);
  // The CSRF token of the sign-in that sent a deletion without an answer; null when there is none.
  const lostSession = useRef<string | null>(null);
  const sends = useRef(0);
  const [rereading, setRereading] = useState(false);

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
    if (lostSession.current !== null) {
      tokenRef.current = null;
      setState("signed-out");
    } else {
      setMessage(SIGN_IN_FIRST);
      setState("error");
    }
  }

  /** Reads whether the sign-in that sent a deletion without an answer still works, and says so. */
  async function readAfterLostReply() {
    const sent = sends.current;
    const read = await readStatus().then(
      () => "live",
      (reason) => (reason instanceof SignedOutError ? "ended" : "unread")
    );
    // A retry sent while this read was away gives its own answer.
    if (!tokenRef.current || sends.current !== sent) return;
    setGate(null);
    if (read === "unread") return setState("unread");
    // Another account's sign-in says nothing about this deletion.
    if (read === "ended" || csrfCookie() !== lostSession.current) return signInEnded();
    // A deletion ends the sign-in in the same step, but a request can still be on its way.
    setMessage(NOT_STARTED);
    setState("ready");
  }

  async function readAgain() {
    setRereading(true);
    await readAfterLostReply();
    setRereading(false);
  }

  async function sendDeletion(lock: LockedCellProof) {
    const csrf = csrfCookie();
    sends.current += 1;
    try {
      // Deletion can make several consecutive calls to the billing provider.
      await postLockChange(
        "/api/evermatter/deletion/confirm",
        { token: tokenRef.current, ...lock },
        60_000
      );
    } catch (error) {
      // Deletion revokes the session, but a sign-in can also end for other reasons. A browser can
      // send the request again by itself, and the echo of a started deletion finds no session.
      if (sessionEnded(error) || lostReply(error)) lostSession.current = csrf;
      if (lostReply(error)) void readAfterLostReply();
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
      if (sessionEnded(error) || linkSpent(error)) return signInEnded();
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
      if (sessionEnded(error) || linkSpent(error)) {
        signInEnded();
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
          state === "checking" || state === "ready" || state === "deleting" ? "confirm" : state
        }
        // An answer to the person's press takes the focus that the pressed button had.
        focusHeading={
          state === "pending" ||
          state === "signed-out" ||
          state === "unread" ||
          (state === "ready" && message !== "") ||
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
            {/* No sign-in link: an account in deletion gets no sign-in code. */}
            <StepHeading title="Your sign-in has ended" />
            <StepNotice attention announce>
              Deletion may have started. If it has, we email you when it is finished.
            </StepNotice>
            <StepNote>If you can still sign in, request a fresh deletion email from Home.</StepNote>
          </>
        ) : state === "unread" ? (
          <>
            <StepHeading title="Check whether deletion started" />
            <StepNotice attention announce>
              Can’t reach Evermatter. Deletion may have started. If it has, we email you when it is
              finished.
            </StepNotice>
            <StepActions
              primary={{
                label: rereading ? "Checking…" : "Check again",
                working: rereading,
                onClick: () => void readAgain(),
              }}
            />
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
