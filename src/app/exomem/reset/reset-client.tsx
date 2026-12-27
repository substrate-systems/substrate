"use client";

import { useId, useState, type FormEvent } from "react";
import { CodeSlots } from "@/components/exomem/CodeSlots";
import { TextField } from "@/components/exomem/TextField";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import { JourneyPage } from "../_journey/JourneyPage";
import { startCopy } from "../_journey/copy";
import { StepActions, StepHeading, StepNotice } from "../_journey/parts";
import journey from "../_journey/journey.module.css";
import { codeShapeValid, signSessionChallenge } from "../_factors/codes";
import { resetCancelCopy } from "../_factors/copy";
import {
  cancelResetWithApp,
  cancelResetWithCode,
  refusalCode,
  resetCancelCodeChallenge,
  type CancelCodeKeySignature,
} from "../_factors/factor-api";

type Screen = { kind: "email" } | { kind: "proofs"; email: string } | { kind: "cancelled" };

/**
 * The cancel page (add-sign-in-reset decision 4): the person types the account's email and
 * gives a proof the account holds — two consecutive codes of the authenticator app, or the
 * recovery code's signatures. Every proof answers the same way for a wrong proof, an unknown
 * address and an account with nothing waiting, so the page carries no verdict before a cancel.
 */
export default function ResetClient() {
  const [screen, setScreen] = useState<Screen>({ kind: "email" });

  return (
    <JourneyPage
      kind={screen.kind === "cancelled" ? "done" : "live"}
      stepKey={`reset-${screen.kind}`}
      focusHeading
    >
      {screen.kind === "email" ? (
        <EmailScreen onEmail={(email) => setScreen({ kind: "proofs", email })} />
      ) : screen.kind === "proofs" ? (
        <ProofsView email={screen.email} onOutcome={() => setScreen({ kind: "cancelled" })} />
      ) : (
        <>
          <StepHeading title={resetCancelCopy.cancelledTitle} lede={resetCancelCopy.cancelled} />
          <StepActions
            primary={{
              label: resetCancelCopy.signIn,
              onClick: () => window.location.replace(appPagePathHere("/exomem/sign-in")),
            }}
          />
        </>
      )}
    </JourneyPage>
  );
}

/** The person names the account by its email; the proofs that follow carry no verdict. */
function EmailScreen({ onEmail }: { onEmail: (email: string) => void }) {
  const [email, setEmail] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    onEmail(trimmed);
  }
  return (
    <>
      <StepHeading title={resetCancelCopy.emailTitle} />
      <form className={journey.form} onSubmit={submit} noValidate>
        <TextField
          surface="page"
          label={resetCancelCopy.emailLabel}
          name="account-email"
          type="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <StepActions
          primaryType="submit"
          primary={{ label: resetCancelCopy.emailNext, onClick: () => {} }}
        />
      </form>
    </>
  );
}

/** The proofs, keyed by the typed email. */
function ProofsView({ email, onOutcome }: { email: string; onOutcome: () => void }) {
  const [working, setWorking] = useState<string | null>(null);
  const [line, setLine] = useState<string | null>(null);
  const [appCode, setAppCode] = useState("");
  const [appNextCode, setAppNextCode] = useState("");
  const [appState, setAppState] = useState<"idle" | "checking" | "refused">("idle");
  const appLineId = useId();
  const [typedCode, setTypedCode] = useState("");

  function lineFor(error: unknown): string {
    return refusalCode(error) === "RATE_LIMITED" ? resetCancelCopy.limited : resetCancelCopy.wrong;
  }

  async function app(digits: string, nextDigits: string) {
    if (working || appState === "checking") return;
    setAppState("checking");
    setLine(null);
    try {
      await cancelResetWithApp(email, digits, nextDigits);
      onOutcome();
    } catch (error) {
      setAppCode("");
      setAppNextCode("");
      setAppState("refused");
      setLine(lineFor(error));
    }
  }

  async function code(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working) return;
    if (!codeShapeValid(typedCode)) {
      setLine(resetCancelCopy.wrong);
      return;
    }
    setWorking("code");
    setLine(null);
    try {
      const challenge = await resetCancelCodeChallenge(email);
      if (!challenge.tenantId) throw new Error("no tenant");
      const signatures: CancelCodeKeySignature[] = [];
      for (const key of challenge.codeKeys) {
        const signature = await signSessionChallenge(
          typedCode,
          challenge.tenantId,
          key.version,
          challenge.challenge
        );
        if (!signature) {
          setLine(resetCancelCopy.wrong);
          setWorking(null);
          return;
        }
        signatures.push({ version: key.version, signature });
      }
      await cancelResetWithCode(email, challenge.challenge, signatures);
      onOutcome();
    } catch (error) {
      setLine(lineFor(error));
      setWorking(null);
    }
  }

  return (
    <>
      <StepHeading title={resetCancelCopy.title} />
      {line ? (
        <StepNotice attention announce>
          {line}
        </StepNotice>
      ) : null}
      <div className={journey.code}>
        <span className={journey.codeLabel} aria-hidden="true">
          {resetCancelCopy.appLabel}
        </span>
        <CodeSlots
          size="step"
          label={resetCancelCopy.appLabel}
          value={appCode}
          onChange={(digits) => {
            setAppCode(digits);
            if (appState === "refused") setAppState("idle");
          }}
          onComplete={(digits) => {
            setAppCode(digits);
            setAppNextCode("");
            if (appState === "refused") setAppState("idle");
          }}
          state={appState === "refused" ? "refused" : appState === "checking" ? "checking" : "idle"}
          describedBy={appLineId}
          name="authenticator-code"
        />
        <p id={appLineId} className={journey.codeLine}>
          {resetCancelCopy.appHint}
        </p>
        {appCode.length === 6 ? (
          <>
            <span className={journey.codeLabel} aria-hidden="true">
              {resetCancelCopy.appNextLabel}
            </span>
            <CodeSlots
              size="step"
              label={resetCancelCopy.appNextLabel}
              value={appNextCode}
              onChange={setAppNextCode}
              onComplete={(digits) => void app(appCode, digits)}
              state={appState === "checking" ? "checking" : "idle"}
              name="authenticator-code-next"
            />
            <p className={journey.codeLine}>{resetCancelCopy.appNextHint}</p>
          </>
        ) : null}
      </div>
      <span className={journey.or}>{startCopy.or}</span>
      <form className={journey.form} onSubmit={(event) => void code(event)} noValidate>
        <TextField
          surface="page"
          label={resetCancelCopy.codeLabel}
          hint={resetCancelCopy.codeHint}
          name="reset-code"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          code
          value={typedCode}
          onChange={(event) => {
            setTypedCode(event.target.value);
            setLine(null);
          }}
        />
        <StepActions
          primaryType="submit"
          primary={{
            label: working === "code" ? resetCancelCopy.appWorking : resetCancelCopy.codePrimary,
            working: working === "code",
            onClick: () => {},
          }}
        />
      </form>
    </>
  );
}
