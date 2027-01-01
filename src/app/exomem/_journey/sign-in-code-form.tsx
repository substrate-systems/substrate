"use client";

import { productHref } from "@/lib/exomem/product-href";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { CodeSlots } from "@/components/exomem/CodeSlots";
import phone from "@/components/exomem/phone.module.css";
import { FORMER_COOKIE_PATHS, moveFormerCookies } from "@/lib/exomem-hosted/hosted-browser";
import {
  OWNER_SIGN_IN_TTL_MS,
  SIGN_IN_CODE_DIGITS,
  SIGN_IN_CODE_MAX_ATTEMPTS,
} from "@/lib/exomem/access-limits";
import { currentExomemTheme, currentExomemThemeChoice } from "@/lib/exomem/theme";
import { followSignIn } from "../_factors/follow";
import {
  clearCodeStep,
  recordRefusedSend,
  saveCodeTries,
  storedCodeTries,
  storedRefusedSends,
} from "./code-step-store";
import { codeCopy, failureCopy } from "./copy";
import styles from "./journey.module.css";
import { StepNotice } from "./parts";

/** Why no code can work in this window any more. */
export type SpentCode = "expired" | "tries";

type Phase =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "refused"; message: string }
  | { kind: "spent"; why: SpentCode };

/**
 * The code from the email, typed in the window that asked for it. The code is the only way in:
 * POST /api/evermatter/access/magic-link/code signs this window in, and the form nonce, when the page
 * has one, ties the destination to this window's own app request. The code of a new person's start
 * or invitation email works the same way.
 *
 * The server answers one refusal for every cause, so it never says whether an account exists. The
 * page knows two causes on its own, from facts it already holds: the browser proof the request set
 * lasts `OWNER_SIGN_IN_TTL_MS` from the send, so after that no code can work here; and the server
 * compares at most `SIGN_IN_CODE_MAX_ATTEMPTS` tries of one email's code.
 *
 * A spent failure budget refuses every code, even a right one, and the server never says so. Once
 * codes from two of this tab's emails were refused, the step names support, who can lift it. Every
 * address gets the line under the same condition, so it says nothing about the account.
 */
export function SignInCode({
  formNonce,
  waiting = false,
  hint,
  sentAt,
  onSpent,
  onSecondStep,
}: {
  formNonce?: string;
  /** The email is still being sent: a code typed now waits for that. */
  waiting?: boolean;
  /** Under the empty field. */
  hint?: string;
  /** When this window's request was sent (ms), or null when the page does not know it. */
  sentAt: number | null;
  /** Tells the step that the person needs a new email to go on. */
  onSpent?: (why: SpentCode | null) => void;
  /** The code was right and the account holds a passkey or an authenticator app: its second step opened. */
  onSecondStep: () => void;
}) {
  const [code, setCode] = useState("");
  // A reload keeps the refused tries of this email (`code-step-store.ts`); the step mounts only
  // in the browser, after a send or a restored step, so the stored count is readable here.
  const [tries, setTries] = useState(() => storedCodeTries(sentAt));
  const [phase, setPhase] = useState<Phase>(() =>
    tries >= SIGN_IN_CODE_MAX_ATTEMPTS ? { kind: "spent", why: "tries" } : { kind: "idle" }
  );
  const [stuck, setStuck] = useState(() => storedRefusedSends() >= 2);
  const lineId = useId();
  const helpId = useId();

  const spent = phase.kind === "spent" ? phase.why : null;
  useEffect(() => onSpent?.(spent), [spent, onSpent]);
  const expired = () => sentAt !== null && Date.now() >= sentAt + OWNER_SIGN_IN_TTL_MS;
  const spendExpired = () => {
    setCode("");
    setPhase({ kind: "spent", why: "expired" });
  };
  useEffect(() => {
    if (sentAt === null) return;
    const left = sentAt + OWNER_SIGN_IN_TTL_MS - Date.now();
    const timer = window.setTimeout(
      () => {
        setCode("");
        setPhase({ kind: "spent", why: "expired" });
      },
      Math.max(0, left)
    );
    return () => window.clearTimeout(timer);
  }, [sentAt]);

  const typedEarly = useEffectEvent(() => {
    if (code.length === SIGN_IN_CODE_DIGITS) void submit(code);
  });
  useEffect(() => {
    if (!waiting) typedEarly();
  }, [waiting]);

  async function submit(digits: string) {
    if (waiting || phase.kind === "checking" || phase.kind === "spent") return;
    // A tab that slept in the background can wake after its timer was due: check before sending.
    if (expired()) {
      spendExpired();
      return;
    }
    setPhase({ kind: "checking" });
    let destination: string | null = null;
    let secondStep = false;
    // Null: the answer never came, which says nothing about the code.
    let refusal: string | null = null;
    // The code was right but the account needs its passkey or app: show the server's words, not a miss.
    let unavailable: string | null = null;
    try {
      await moveFormerCookies(FORMER_COOKIE_PATHS.signIn);
      const response = await fetch("/api/evermatter/access/magic-link/code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: digits,
          ...(formNonce ? { formNonce } : {}),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          emailScheme: currentExomemTheme(document.documentElement),
          themeChoice: currentExomemThemeChoice(document.documentElement),
        }),
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await response.json().catch(() => null)) as {
        destination?: unknown;
        status?: unknown;
        error?: { code?: unknown; message?: unknown };
      } | null;
      if (response.ok && body?.status === "second_step") secondStep = true;
      else if (response.ok && typeof body?.destination === "string") destination = body.destination;
      else if (body?.status === "code_refused") refusal = codeCopy.wrong;
      else if (
        body?.error?.code === "SIGN_IN_UNAVAILABLE" &&
        typeof body.error.message === "string"
      )
        unavailable = body.error.message;
    } catch {
      /* The answer never came. */
    }
    if (secondStep) {
      // The code is used: this tab's stored code step ends with it.
      clearCodeStep();
      onSecondStep();
      return;
    }
    if (followSignIn(destination ?? "")) return;
    setCode("");
    if (unavailable !== null) {
      setPhase({ kind: "refused", message: unavailable });
      return;
    }
    if (refusal === null) {
      setPhase({ kind: "refused", message: failureCopy.generic });
      return;
    }
    const count = tries + 1;
    setTries(count);
    if (sentAt !== null) {
      saveCodeTries(sentAt, count);
      setStuck(recordRefusedSend(sentAt) >= 2);
    }
    setPhase(
      count >= SIGN_IN_CODE_MAX_ATTEMPTS
        ? { kind: "spent", why: "tries" }
        : { kind: "refused", message: refusal }
    );
  }

  const line =
    phase.kind === "refused"
      ? phase.message
      : phase.kind === "spent"
        ? codeCopy.spent[phase.why]
        : phase.kind === "checking"
          ? codeCopy.working
          : hint;
  // A screen reader hears what happened to a code with the field, and not the hint.
  const describedBy = [phase.kind !== "idle" && lineId, stuck && helpId].filter(Boolean).join(" ");
  return (
    <div className={styles.code}>
      {phase.kind === "spent" ? (
        <StepNotice attention announce id={lineId}>
          {line}
        </StepNotice>
      ) : (
        <>
          <CodeSlots
            size="step"
            label={codeCopy.label}
            value={code}
            onChange={(digits) => {
              setCode(digits);
              if (phase.kind === "refused") setPhase({ kind: "idle" });
            }}
            onComplete={(digits) => void submit(digits)}
            state={phase.kind}
            describedBy={describedBy || undefined}
            stepFocus
          />
          {line ? (
            <p
              id={lineId}
              className={
                phase.kind === "refused"
                  ? `${styles.codeLine} ${styles.codeLineAlert}`
                  : styles.codeLine
              }
              data-step-status={phase.kind !== "idle" || undefined}
            >
              {line}
            </p>
          ) : null}
        </>
      )}
      {stuck ? (
        <p id={helpId} className={styles.codeLine}>
          {codeCopy.stuck}{" "}
          <span className={styles.nowrap}>
            <a
              className={`${styles.inlineButton} ${phone.hitArea}`}
              href={productHref("/exomem/support")}
              target="_blank"
              rel="noopener noreferrer"
            >
              {codeCopy.support}
            </a>
          </span>
        </p>
      ) : null}
    </div>
  );
}
