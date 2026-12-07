"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { CodeSlots } from "@/components/exomem/CodeSlots";
import { TextField } from "@/components/exomem/TextField";
import { appPagePathHere, takeFragmentToken } from "@/lib/exomem-hosted/hosted-browser";
import { JourneyPage } from "../_journey/JourneyPage";
import { StepActions, StepHeading, StepNotice } from "../_journey/parts";
import journey from "../_journey/journey.module.css";
import { codeShapeValid, signSessionChallenge } from "../_factors/codes";
import { resetCancelCopy } from "../_factors/copy";
import { dayMonthTime } from "../home/home-format";
import {
  cancelReset,
  cancelResetWithApp,
  cancelResetWithCode,
  readResetCancel,
  refusalCode,
  resetCancelCodeChallenge,
  type CancelCodeKeySignature,
  type ResetCancelIdentity,
  type ResetCancelView,
} from "../_factors/factor-api";

type Screen =
  | { kind: "checking" }
  | { kind: "email" }
  | { kind: "proofs"; email: string }
  | { kind: "invalid" }
  | { kind: "ready"; view: ResetCancelView; token: string }
  | { kind: "cancelled" }
  | { kind: "ended"; view: ResetCancelView };

/**
 * The cancel page (add-sign-in-reset decision 4): the emailed link's token lives in the
 * fragment and leaves the browser only inside a POST. Opening the page reads and changes
 * nothing; "Cancel the reset" cancels on the mailbox's word alone, and each proof the account
 * still holds cancels with the cool-down. With no token the person types the account's email,
 * and the same proofs answer identically whether the address has a reset or not.
 */
export default function ResetClient() {
  const started = useRef(false);
  const [screen, setScreen] = useState<Screen>({ kind: "checking" });

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = takeFragmentToken();
    if (!token) {
      queueMicrotask(() => setScreen({ kind: "email" }));
      return;
    }
    void readResetCancel(token)
      .then((view) =>
        setScreen(
          view.state === "waiting"
            ? { kind: "ready", view, token }
            : view.state === "cancelled"
              ? { kind: "cancelled" }
              : { kind: "ended", view }
        )
      )
      .catch(() => setScreen({ kind: "invalid" }));
  }, []);

  const stopped = screen.kind === "invalid";
  return (
    <JourneyPage
      kind={screen.kind === "checking" ? "hold" : stopped ? "stop" : "quiet"}
      stepKey={`reset-${screen.kind}`}
      focusHeading={screen.kind !== "checking"}
    >
      {screen.kind === "checking" ? null : stopped ? (
        <>
          <StepHeading title={resetCancelCopy.invalidTitle} />
          <StepNotice>{resetCancelCopy.invalid}</StepNotice>
        </>
      ) : screen.kind === "email" ? (
        <EmailScreen onEmail={(email) => setScreen({ kind: "proofs", email })} />
      ) : screen.kind === "proofs" ? (
        <ProofsView
          identity={{ email: screen.email }}
          times={null}
          showPlain={false}
          showApp
          showCodeKey
          onOutcome={() => setScreen({ kind: "cancelled" })}
        />
      ) : screen.kind === "cancelled" ? (
        <>
          <StepHeading title={resetCancelCopy.cancelledTitle} lede={resetCancelCopy.cancelled} />
          <StepActions
            primary={{
              label: resetCancelCopy.signIn,
              onClick: () => window.location.replace(appPagePathHere("/exomem/sign-in")),
            }}
          />
        </>
      ) : screen.kind === "ended" ? (
        <>
          <StepHeading
            title={screen.view.state === "finished" ? resetCancelCopy.finishedTitle : resetCancelCopy.endedTitle}
            lede={screen.view.state === "finished" ? resetCancelCopy.finished : resetCancelCopy.ended}
          />
          <StepActions
            primary={{
              label: resetCancelCopy.signIn,
              onClick: () => window.location.replace(appPagePathHere("/exomem/sign-in")),
            }}
          />
        </>
      ) : (
        <ProofsView
          identity={{ token: screen.token }}
          times={{ requestedAt: screen.view.requestedAt, dueAt: screen.view.dueAt }}
          showPlain
          showApp={screen.view.proofs.app}
          showCodeKey={screen.view.proofs.codeKeys.length > 0}
          onOutcome={(outcome) =>
            setScreen(outcome === "cancelled" ? { kind: "cancelled" } : { kind: "ended", view: screen.view })
          }
        />
      )}
    </JourneyPage>
  );
}

/**
 * No token in the link: the person names the account by its email. The proofs that follow
 * answer the same way for a wrong proof, an unknown address and an account with nothing waiting,
 * so this screen carries no verdict at all.
 */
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
      <StepHeading title={resetCancelCopy.emailTitle} lede={resetCancelCopy.emailLede} />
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
        <StepActions primaryType="submit" primary={{ label: resetCancelCopy.emailNext, onClick: () => {} }} />
      </form>
    </>
  );
}

/** The proofs, keyed by the emailed token or by the typed email — the same forms either way. */
function ProofsView({
  identity,
  times,
  showPlain,
  showApp,
  showCodeKey,
  onOutcome,
}: {
  identity: ResetCancelIdentity;
  times: { requestedAt: string; dueAt: string } | null;
  showPlain: boolean;
  showApp: boolean;
  showCodeKey: boolean;
  onOutcome: (outcome: "cancelled" | "ended") => void;
}) {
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

  async function plain() {
    if (working || !identity.token) return;
    setWorking("plain");
    setLine(null);
    try {
      onOutcome(await cancelReset(identity.token));
    } catch (error) {
      setLine(refusalCode(error) === "RATE_LIMITED" ? resetCancelCopy.limited : resetCancelCopy.failed);
      setWorking(null);
    }
  }

  async function app(digits: string, nextDigits: string) {
    if (working || appState === "checking") return;
    setAppState("checking");
    setLine(null);
    try {
      onOutcome(await cancelResetWithApp(identity, digits, nextDigits));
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
      const challenge = await resetCancelCodeChallenge(identity);
      if (!challenge.tenantId) throw new Error("no tenant");
      const signatures: CancelCodeKeySignature[] = [];
      for (const key of challenge.codeKeys) {
        const signature = await signSessionChallenge(typedCode, challenge.tenantId, key.version, challenge.challenge);
        if (!signature) {
          setLine(resetCancelCopy.wrong);
          setWorking(null);
          return;
        }
        signatures.push({ version: key.version, signature });
      }
      onOutcome(await cancelResetWithCode(identity, challenge.challenge, signatures));
    } catch (error) {
      setLine(lineFor(error));
      setWorking(null);
    }
  }

  return (
    <>
      <StepHeading
        title={resetCancelCopy.title}
        lede={
          times
            ? resetCancelCopy.lede(dayMonthTime(times.requestedAt), dayMonthTime(times.dueAt))
            : resetCancelCopy.proofsLede
        }
      />
      {showPlain ? (
        <div className={journey.actions}>
          <div className={journey.primary}>
            <Button variant="primary" size="page" working={working === "plain"} onClick={() => void plain()} data-step-focus>
              {working === "plain" ? resetCancelCopy.cancelling : resetCancelCopy.cancel}
            </Button>
          </div>
          <p className={journey.codeLine}>{resetCancelCopy.cancelLine}</p>
        </div>
      ) : null}
      {showPlain && (showApp || showCodeKey) ? (
        <p className={journey.codeLine}>{resetCancelCopy.proofsTitle}</p>
      ) : null}
      {showApp ? (
        <div className={journey.code}>
          <CodeSlots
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
          <p id={appLineId} className={journey.codeLine}>{resetCancelCopy.appHint}</p>
          {appCode.length === 6 ? (
            <>
              <CodeSlots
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
      ) : null}
      {showCodeKey ? (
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
            primary={{ label: working === "code" ? resetCancelCopy.appWorking : resetCancelCopy.codePrimary, working: working === "code", onClick: () => {} }}
          />
        </form>
      ) : null}
      {line ? (
        <p className={`${journey.codeLine} ${journey.codeLineAlert}`} data-step-status>
          {line}
        </p>
      ) : null}
    </>
  );
}
