"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { CodeSlots } from "@/components/exomem/CodeSlots";
import { TextField } from "@/components/exomem/TextField";
import { appPagePathHere, takeFragmentToken } from "@/lib/exomem-hosted/hosted-browser";
import { JourneyPage } from "../_journey/JourneyPage";
import { StepActions, StepHeading, StepNotice } from "../_journey/parts";
import journey from "../_journey/journey.module.css";
import { authenticate, CeremonyError, sendAssertion, useWebAuthnRuns } from "../_factors/ceremony";
import { codeShapeValid, signHexChallenge } from "../_factors/codes";
import { resetCancelCopy } from "../_factors/copy";
import { dayMonthTime } from "../home/home-format";
import {
  cancelReset,
  cancelResetWithApp,
  cancelResetWithCode,
  cancelResetWithPasskey,
  readResetCancel,
  refusalCode,
  resetCancelCodeChallenge,
  resetCancelPasskeyOptions,
  type CodeKeySignature,
  type ResetCancelView,
} from "../_factors/factor-api";
import styles from "../_factors/factors.module.css";

type Screen =
  | { kind: "checking" }
  | { kind: "invalid" }
  | { kind: "ready"; view: ResetCancelView }
  | { kind: "cancelled" }
  | { kind: "ended"; view: ResetCancelView };

/**
 * The start email's cancel page (add-sign-in-reset decision 4): the link's token lives in the
 * fragment and leaves the browser only inside a POST. Opening the page reads and changes
 * nothing; "Cancel the reset" cancels on the mailbox's word alone, and each proof the account
 * still holds cancels with the cool-down.
 */
export default function ResetClient() {
  const started = useRef(false);
  const token = useRef<string | null>(null);
  const [screen, setScreen] = useState<Screen>({ kind: "checking" });
  const runs = useWebAuthnRuns();

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    token.current = takeFragmentToken();
    if (!token.current) {
      queueMicrotask(() => setScreen({ kind: "invalid" }));
      return;
    }
    void readResetCancel(token.current)
      .then((view) =>
        setScreen(
          view.state === "waiting"
            ? { kind: "ready", view }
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
        <CancelView
          view={screen.view}
          token={token.current!}
          runs={runs}
          onOutcome={(outcome) => setScreen(outcome === "cancelled" ? { kind: "cancelled" } : { kind: "ended", view: screen.view })}
        />
      )}
    </JourneyPage>
  );
}

/** The waiting reset: the plain cancel, then the proofs the account still holds. */
function CancelView({
  view,
  token,
  runs,
  onOutcome,
}: {
  view: ResetCancelView;
  token: string;
  runs: boolean;
  onOutcome: (outcome: "cancelled" | "ended") => void;
}) {
  const [working, setWorking] = useState<string | null>(null);
  const [line, setLine] = useState<string | null>(null);
  const [appCode, setAppCode] = useState("");
  const [appState, setAppState] = useState<"idle" | "checking" | "refused">("idle");
  const appLineId = useId();
  const [typedCode, setTypedCode] = useState("");

  function lineFor(error: unknown): string {
    return refusalCode(error) === "RATE_LIMITED" ? resetCancelCopy.limited : resetCancelCopy.wrong;
  }

  async function plain() {
    if (working) return;
    setWorking("plain");
    setLine(null);
    try {
      onOutcome(await cancelReset(token));
    } catch (error) {
      setLine(refusalCode(error) === "RATE_LIMITED" ? resetCancelCopy.limited : resetCancelCopy.failed);
      setWorking(null);
    }
  }

  async function passkey() {
    if (working || !runs) return;
    setWorking("passkey");
    setLine(null);
    try {
      for (let attempt = 0; ; attempt += 1) {
        const options = await resetCancelPasskeyOptions(token);
        const response = await authenticate(options, {});
        try {
          const outcome = await sendAssertion(options, response, () =>
            cancelResetWithPasskey(token, response)
          );
          onOutcome(outcome);
          return;
        } catch (error) {
          if (refusalCode(error) === "CEREMONY_EXPIRED" && attempt === 0) continue;
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof CeremonyError) {
        setLine(error.failure === "aborted" ? null : resetCancelCopy.failed);
      } else setLine(lineFor(error));
      setWorking(null);
    }
  }

  async function app(digits: string) {
    if (working || appState === "checking") return;
    setAppState("checking");
    setLine(null);
    try {
      onOutcome(await cancelResetWithApp(token, digits));
    } catch (error) {
      setAppCode("");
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
      const challenge = await resetCancelCodeChallenge(token);
      if (!challenge.tenantId) throw new Error("no tenant");
      const signatures: CodeKeySignature[] = [];
      for (const key of challenge.codeKeys) {
        const signature = await signHexChallenge(typedCode, challenge.tenantId, key.version, challenge.challenge);
        if (!signature) {
          setLine(resetCancelCopy.wrong);
          setWorking(null);
          return;
        }
        signatures.push({ codeKeyId: key.id, signature });
      }
      onOutcome(await cancelResetWithCode(token, challenge.challenge, signatures));
    } catch (error) {
      setLine(lineFor(error));
      setWorking(null);
    }
  }

  return (
    <>
      <StepHeading
        title={resetCancelCopy.title}
        lede={resetCancelCopy.lede(dayMonthTime(view.requestedAt), dayMonthTime(view.dueAt))}
      />
      <div className={journey.actions}>
        <div className={journey.primary}>
          <Button variant="primary" size="page" working={working === "plain"} onClick={() => void plain()} data-step-focus>
            {working === "plain" ? resetCancelCopy.cancelling : resetCancelCopy.cancel}
          </Button>
        </div>
        <p className={journey.codeLine}>{resetCancelCopy.cancelLine}</p>
      </div>
      {view.proofs.passkey || view.proofs.app || view.proofs.codeKeys.length > 0 ? (
        <p className={journey.codeLine}>{resetCancelCopy.proofsTitle}</p>
      ) : null}
      {view.proofs.passkey ? (
        <div className={journey.actions}>
          <Button
            variant="secondary"
            size="page"
            working={working === "passkey"}
            disabled={!runs}
            onClick={() => void passkey()}
          >
            {working === "passkey" ? resetCancelCopy.passkeyWorking : resetCancelCopy.passkey}
          </Button>
        </div>
      ) : null}
      {view.proofs.app ? (
        <div className={journey.code}>
          <CodeSlots
            label={resetCancelCopy.appLabel}
            value={appCode}
            onChange={(digits) => {
              setAppCode(digits);
              if (appState === "refused") setAppState("idle");
            }}
            onComplete={(digits) => void app(digits)}
            state={appState === "refused" ? "refused" : appState === "checking" ? "checking" : "idle"}
            describedBy={appLineId}
            name="authenticator-code"
          />
          <p id={appLineId} className={journey.codeLine}>{resetCancelCopy.appHint}</p>
        </div>
      ) : null}
      {view.proofs.codeKeys.length > 0 ? (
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
