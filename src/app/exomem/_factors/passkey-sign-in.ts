"use client";

import { useEffect, useRef, useState } from "react";
import {
  authenticate,
  autofillRuns,
  cancelCeremony,
  CeremonyError,
  sendAssertion,
  useWebAuthnRuns,
} from "./ceremony";
import { passkeySignInCopy } from "./copy";
import { refusalCode, signInOptions, signInWithPasskey } from "./factor-api";
import { followSignIn } from "./follow";

function refusedText(code: string | null): string {
  if (code === "PASSKEY_UNKNOWN") return passkeySignInCopy.unknown;
  return code === "FACTOR_REFUSED" ? passkeySignInCopy.refused : passkeySignInCopy.failed;
}

/**
 * A passkey sign-in on its own (decision 2), from the email field's autofill and from "Sign in
 * with a passkey". Autofill waits while the page stays open; its challenge lasts an hour, and a
 * refusal as expired asks for new options and waits again (decision 4). Nothing aborts a waiting
 * request on a timer.
 */
export function usePasskeySignIn({
  enabled,
  formNonce,
  returnTo = null,
}: {
  enabled: boolean;
  formNonce: string | null;
  /** A download path the page admitted; a follow admits it again before it wins. */
  returnTo?: string | null;
}) {
  // Whether this window can run a ceremony: known only after hydration.
  const runs = useWebAuthnRuns() && enabled;
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // Bumped to start autofill again after a modal ceremony or a refusal.
  const [round, setRound] = useState(0);
  const modalRunning = useRef(false);

  useEffect(() => {
    if (!runs) return;
    let live = true;
    async function waitInAutofill() {
      if (!(await autofillRuns())) return;
      for (;;) {
        if (!live || modalRunning.current) return;
        try {
          const options = await signInOptions();
          const response = await authenticate(options, { autofill: true });
          if (!live) return;
          setWorking(true);
          const { destination } = await sendAssertion(options, response, () =>
            signInWithPasskey(response, formNonce)
          );
          if (followSignIn(destination, returnTo)) return;
          setMessage(passkeySignInCopy.failed);
        } catch (error) {
          // The page moved on, or the button started its own ceremony: that one takes over and
          // owns `working`. Clearing it here would hide the button's waiting state.
          if (!live || modalRunning.current) return;
          setWorking(false);
          if (error instanceof CeremonyError && error.failure === "aborted") return;
          if (refusalCode(error) === "CEREMONY_EXPIRED") continue;
          if (error instanceof CeremonyError) {
            // A failed autofill ceremony is not retried in a loop; the button still works.
            if (error.failure === "failed" || error.failure === "duplicate")
              setMessage(passkeySignInCopy.failed);
            return;
          } else {
            setMessage(refusedText(refusalCode(error)));
          }
        }
      }
    }
    void waitInAutofill();
    return () => {
      live = false;
      cancelCeremony();
    };
  }, [runs, formNonce, returnTo, round]);

  async function signInWithButton() {
    if (working) return;
    modalRunning.current = true;
    setWorking(true);
    setMessage(null);
    try {
      for (let attempt = 0; ; attempt += 1) {
        // Starting this ceremony aborts the waiting autofill request.
        const options = await signInOptions();
        const response = await authenticate(options);
        try {
          const { destination } = await sendAssertion(options, response, () =>
            signInWithPasskey(response, formNonce)
          );
          if (followSignIn(destination, returnTo)) return;
          setMessage(passkeySignInCopy.failed);
          break;
        } catch (error) {
          if (refusalCode(error) === "CEREMONY_EXPIRED" && attempt === 0) continue;
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof CeremonyError) {
        // A person who closed the prompt chose not to; nothing to say.
        if (error.failure !== "stopped" && error.failure !== "aborted")
          setMessage(passkeySignInCopy.failed);
      } else {
        setMessage(refusedText(refusalCode(error)));
      }
    }
    modalRunning.current = false;
    setWorking(false);
    setRound((count) => count + 1);
  }

  return {
    /** Show "Sign in with a passkey": the page offers passkeys and this window can run one. */
    offered: runs,
    working,
    message,
    clearMessage: () => setMessage(null),
    signInWithButton,
  };
}
