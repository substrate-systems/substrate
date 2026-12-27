"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { CodeSlots } from "@/components/exomem/CodeSlots";
import { TextField } from "@/components/exomem/TextField";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import { JourneyPage, type AppTile } from "../_journey/JourneyPage";
import { startCopy } from "../_journey/copy";
import {
  FactsCard,
  StepActions,
  StepHeading,
  StepLink,
  StepNote,
  StepNotice,
  WaitNote,
} from "../_journey/parts";
import journey from "../_journey/journey.module.css";
import {
  authenticate,
  CeremonyError,
  hybridMayWork,
  sendAssertion,
  useWebAuthnRuns,
} from "./ceremony";
import { codeShapeValid, signHexChallenge } from "./codes";
import { recoveryCopy, resetStepCopy, secondStepCopy } from "./copy";
import { focusElement } from "./focus";
import { followSignIn } from "./follow";
import {
  finishSignInReset,
  readSecondStep,
  recover,
  refusalCode,
  secondStepApp,
  secondStepOptions,
  secondStepPasskey,
  secondStepRecoveryChallenge,
  startSignInReset,
  type CodeKeySignature,
  type SecondStepView,
} from "./factor-api";
import styles from "./factors.module.css";

type Screen =
  | { kind: "reading" }
  | { kind: "unread" }
  | { kind: "expired" }
  | { kind: "main"; view: SecondStepView }
  | { kind: "ways"; view: SecondStepView }
  | { kind: "recover"; view: SecondStepView }
  | { kind: "reset"; view: SecondStepView };

/** Why the passkey did not finish, which decides the fallbacks shown under it (decision 11). */
type PasskeyTrouble = "stopped" | "refused" | "unknown" | "limited" | "failed" | null;

type Capabilities = { passkeysHere: boolean; runs: boolean; hybrid: boolean };

/**
 * The second step after a correct emailed code: a passkey of the account, the authenticator
 * app's code, and the fallbacks of design decision 11 ending in recovery. The step lives 10
 * minutes in an HTTP-only cookie (`GET /api/evermatter/access/second-step` says what it offers).
 */
/** Why a second step follows the emailed code, named from what this account has. */
function secondStepLede(view: SecondStepView, passkeyUsable: boolean): string {
  const app = view.authenticatorApp === "active";
  if (passkeyUsable && app) return secondStepCopy.ledeEither;
  if (app) return secondStepCopy.ledeApp;
  return passkeyUsable ? secondStepCopy.ledePasskey : secondStepCopy.ledeOther;
}

export function SecondStep({
  passkeysHere,
  app,
  onRestart,
}: {
  /** The page serves under the passkeys' relying party (`passkeysOffered`). */
  passkeysHere: boolean;
  app?: AppTile;
  /** Back to the email step: the step expired or ran out of tries. */
  onRestart: () => void;
}) {
  const [screen, setScreen] = useState<Screen>({ kind: "reading" });
  const runs = useWebAuthnRuns();
  const [hybrid, setHybrid] = useState(false);
  const [announce, setAnnounce] = useState(0);

  const load = useCallback(async () => {
    setScreen({ kind: "reading" });
    try {
      setScreen({ kind: "main", view: await readSecondStep() });
    } catch (error) {
      setScreen(
        refusalCode(error) === "SECOND_STEP_INVALID" ? { kind: "expired" } : { kind: "unread" }
      );
    }
  }, []);
  useEffect(() => {
    let live = true;
    void hybridMayWork().then((may) => live && setHybrid(may));
    // The first read starts after the effect, as Home's reads do.
    queueMicrotask(() => {
      if (live) void load();
    });
    return () => {
      live = false;
    };
  }, [load]);

  const view = "view" in screen ? screen.view : null;
  const expiresAt = view?.expiresAt ?? null;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(
      () => setScreen({ kind: "expired" }),
      Math.max(0, Date.parse(expiresAt) - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  const expire = () => setScreen({ kind: "expired" });
  const capabilities = { passkeysHere, runs, hybrid };
  const stopped = screen.kind === "unread" || screen.kind === "expired";

  return (
    <JourneyPage
      kind={screen.kind === "reading" ? "hold" : stopped ? "stop" : "live"}
      stepKey={`second-${screen.kind}`}
      app={app}
      focusHeading={screen.kind !== "reading"}
      announceKey={announce}
    >
      {screen.kind === "reading" ? null : stopped ? (
        <>
          <StepHeading
            title={screen.kind === "expired" ? secondStepCopy.expired : secondStepCopy.unreadTitle}
          />
          <StepActions
            primary={
              screen.kind === "expired"
                ? { label: secondStepCopy.startAgain, onClick: onRestart }
                : { label: secondStepCopy.tryAgain, onClick: () => void load() }
            }
          />
        </>
      ) : screen.kind === "ways" ? (
        <OtherWays
          view={screen.view}
          capabilities={capabilities}
          onBack={() => setScreen({ kind: "main", view: screen.view })}
          onRecover={() => setScreen({ kind: "recover", view: screen.view })}
          onReset={() => setScreen({ kind: "reset", view: screen.view })}
          onExpired={expire}
        />
      ) : screen.kind === "recover" ? (
        <RecoverWithCode
          view={screen.view}
          onBack={() => setScreen({ kind: "ways", view: screen.view })}
          onReset={() => setScreen({ kind: "reset", view: screen.view })}
          onExpired={expire}
          onRefused={() => setAnnounce((count) => count + 1)}
        />
      ) : screen.kind === "reset" ? (
        <ResetScreen
          view={screen.view}
          onBack={() => setScreen({ kind: "ways", view: screen.view })}
          onChanged={(view) => setScreen({ kind: "reset", view })}
          onExpired={expire}
        />
      ) : (
        <MainStep
          view={screen.view}
          capabilities={capabilities}
          onLost={() => setScreen({ kind: "ways", view: screen.view })}
          onExpired={expire}
        />
      )}
    </JourneyPage>
  );
}

/** Runs the second step's passkey ceremony; `hybrid` asks the browser for another device's QR code. */
function usePasskeyStep(onExpired: () => void) {
  const [working, setWorking] = useState<"here" | "hybrid" | null>(null);
  const [trouble, setTrouble] = useState<PasskeyTrouble>(null);
  const run = async (hybrid: boolean) => {
    if (working) return;
    setWorking(hybrid ? "hybrid" : "here");
    setTrouble(null);
    try {
      // A refusal as expired asks for new options and starts again (decision 4).
      for (let attempt = 0; ; attempt += 1) {
        const options = await secondStepOptions();
        const response = await authenticate(options, hybrid ? { hints: ["hybrid"] } : {});
        try {
          // The options list only this account's passkeys, so an unknown one here was revoked.
          const { destination } = await sendAssertion(options, response, () =>
            secondStepPasskey(response)
          );
          if (followSignIn(destination)) return;
          setTrouble("failed");
          break;
        } catch (error) {
          if (refusalCode(error) === "CEREMONY_EXPIRED" && attempt === 0) continue;
          throw error;
        }
      }
    } catch (error) {
      const code = refusalCode(error);
      if (code === "SECOND_STEP_INVALID") return onExpired();
      if (error instanceof CeremonyError) {
        setTrouble(
          error.failure === "aborted" ? null : error.failure === "stopped" ? "stopped" : "failed"
        );
      } else
        setTrouble(
          code === "PASSKEY_UNKNOWN"
            ? "unknown"
            : code === "FACTOR_REFUSED"
              ? "refused"
              : code === "RATE_LIMITED"
                ? "limited"
                : "failed"
        );
    }
    setWorking(null);
  };
  return { working, trouble, run };
}

function troubleText(trouble: PasskeyTrouble): string | null {
  if (trouble === "stopped") return secondStepCopy.stopped;
  if (trouble === "refused") return secondStepCopy.refused;
  if (trouble === "unknown") return secondStepCopy.unknown;
  if (trouble === "limited") return secondStepCopy.limited;
  if (trouble === "failed") return secondStepCopy.failed;
  return null;
}

function MainStep({
  view,
  capabilities,
  onLost,
  onExpired,
}: {
  view: SecondStepView;
  capabilities: Capabilities;
  onLost: () => void;
  onExpired: () => void;
}) {
  const passkey = usePasskeyStep(onExpired);
  const [code, setCode] = useState("");
  const [appState, setAppState] = useState<"idle" | "checking" | "refused" | "spent">(
    view.authenticatorApp === "locked" ? "spent" : "idle"
  );
  const [appLine, setAppLine] = useState<string>(secondStepCopy.appHint);
  const appLineId = useId();
  const passkeyUsable = view.passkey && capabilities.passkeysHere && capabilities.runs;

  async function submitApp(digits: string) {
    if (appState === "checking" || appState === "spent") return;
    setAppState("checking");
    setAppLine(secondStepCopy.appWorking);
    try {
      const { destination } = await secondStepApp(digits);
      if (followSignIn(destination)) return;
      setAppState("refused");
      setAppLine(secondStepCopy.failed);
    } catch (error) {
      const code = refusalCode(error);
      if (code === "SECOND_STEP_INVALID") return onExpired();
      setCode("");
      if (code === "AUTHENTICATOR_LOCKED") {
        setAppState("spent");
        setAppLine(secondStepCopy.appLocked);
      } else {
        setAppState("refused");
        setAppLine(
          code === "FACTOR_REFUSED"
            ? secondStepCopy.appWrong
            : code === "RATE_LIMITED"
              ? secondStepCopy.limited
              : secondStepCopy.failed
        );
      }
    }
  }

  const trouble = troubleText(passkey.trouble);
  return (
    <>
      <StepHeading title={secondStepCopy.title} lede={secondStepLede(view, passkeyUsable)} />
      {view.passkey && !capabilities.passkeysHere ? (
        <StepNotice>{secondStepCopy.unavailableHere}</StepNotice>
      ) : null}
      {view.passkey && capabilities.passkeysHere && !capabilities.runs ? (
        <StepNotice>{`${secondStepCopy.cantRun} ${secondStepCopy.otherBrowserAlone}`}</StepNotice>
      ) : null}
      {trouble ? (
        <StepNotice attention announce>
          {capabilities.hybrid ? trouble : `${trouble} ${secondStepCopy.otherBrowserAlone}`}
        </StepNotice>
      ) : null}
      {passkeyUsable ? (
        <div className={journey.actions}>
          <div className={journey.primary}>
            <Button
              variant="primary"
              size="step"
              working={passkey.working === "here"}
              onClick={() => void passkey.run(false)}
              data-step-focus
            >
              {passkey.working === "here" ? secondStepCopy.working : secondStepCopy.usePasskey}
            </Button>
          </div>
          {/* After a failed passkey the other ways come first (decision 11): another device,
              then another browser; the app and recovery stay below. */}
          {trouble && capabilities.hybrid ? (
            <>
              <div className={journey.primary}>
                <Button
                  size="step"
                  working={passkey.working === "hybrid"}
                  onClick={() => void passkey.run(true)}
                >
                  {passkey.working === "hybrid"
                    ? secondStepCopy.working
                    : secondStepCopy.otherDevice}
                </Button>
              </div>
              <StepNote>{secondStepCopy.otherBrowser}</StepNote>
            </>
          ) : null}
        </div>
      ) : null}
      {passkeyUsable && view.authenticatorApp !== null ? (
        <span className={journey.or}>{startCopy.or}</span>
      ) : null}
      {view.authenticatorApp !== null ? (
        <div className={journey.code}>
          <span className={journey.codeLabel} aria-hidden="true">
            {secondStepCopy.appLabel}
          </span>
          <CodeSlots
            size="step"
            label={secondStepCopy.appLabel}
            value={code}
            onChange={(digits) => {
              setCode(digits);
              if (appState === "refused") {
                setAppState("idle");
                setAppLine(secondStepCopy.appHint);
              }
            }}
            onComplete={(digits) => void submitApp(digits)}
            state={appState === "spent" ? "spent" : appState}
            describedBy={appLineId}
            name="authenticator-code"
            stepFocus={!passkeyUsable && view.authenticatorApp === "active"}
          />
          <p
            id={appLineId}
            className={
              appState === "refused" || appState === "spent"
                ? `${journey.codeLine} ${journey.codeLineAlert}`
                : journey.codeLine
            }
            data-step-status
          >
            {view.authenticatorApp === "locked" ? secondStepCopy.appLocked : appLine}
          </p>
        </div>
      ) : null}
      {view.reset.kind === "waiting" ? <CancelResetLink /> : null}
      <StepActions secondary={{ label: secondStepCopy.lost, onClick: onLost }} />
    </>
  );
}

/** While a reset waits: the cancel page's link — a locked app's code reaches it there. */
function CancelResetLink() {
  return <StepLink href={appPagePathHere("/exomem/reset")}>{resetStepCopy.cancelLink}</StepLink>;
}

/** "Lost your passkey or authenticator app?": another device, another browser, and recovery last. */
function OtherWays({
  view,
  capabilities,
  onBack,
  onRecover,
  onReset,
  onExpired,
}: {
  view: SecondStepView;
  capabilities: Capabilities;
  onBack: () => void;
  onRecover: () => void;
  onReset: () => void;
  onExpired: () => void;
}) {
  const passkey = usePasskeyStep(onExpired);
  const removesId = useId();
  const otherDevice =
    view.passkey && capabilities.passkeysHere && capabilities.runs && capabilities.hybrid;
  const trouble = troubleText(passkey.trouble);
  return (
    <>
      <StepHeading title={secondStepCopy.lost} />
      <div className={styles.ways}>
        {otherDevice ? (
          <div className={styles.way}>
            <Button
              size="step"
              working={passkey.working !== null}
              onClick={() => void passkey.run(true)}
            >
              {passkey.working ? secondStepCopy.working : secondStepCopy.otherDevice}
            </Button>
            {trouble ? (
              <StepNotice attention announce>
                {trouble}
              </StepNotice>
            ) : null}
          </div>
        ) : null}
        {view.passkey ? <StepNote>{secondStepCopy.otherBrowserAlone}</StepNote> : null}
        <div className={`${styles.way} ${view.reset.kind === "none" ? styles.wayLast : ""}`}>
          <Button
            size="step"
            onClick={onRecover}
            disabled={!view.recoveryCode}
            aria-describedby={removesId}
          >
            {recoveryCopy.title}
          </Button>
          <p id={removesId} className={journey.note}>
            {view.recoveryCode ? recoveryCopy.removes : recoveryCopy.none}
          </p>
        </div>
        {view.reset.kind !== "none" ? (
          <div className={`${styles.way} ${styles.wayLast}`}>
            <Button size="step" onClick={onReset}>
              {resetStepCopy.lost}
            </Button>
          </div>
        ) : null}
      </div>
      <StepActions secondary={{ label: recoveryCopy.back, onClick: onBack }} />
    </>
  );
}

/** Recovery with a recovery or contact code (decision 7); the code never leaves this page. */
function RecoverWithCode({
  view,
  onBack,
  onReset,
  onExpired,
  onRefused,
}: {
  view: SecondStepView;
  onBack: () => void;
  onReset: () => void;
  onExpired: () => void;
  onRefused: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function refuse(message: string) {
    setError(message);
    onRefused();
    // A refused code returns the focus to the field it was typed into.
    focusElement(document.querySelector('input[name="recovery-code"]'));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working) return;
    if (!codeShapeValid(typed)) return refuse(recoveryCopy.malformed);
    setWorking(true);
    setError(null);
    try {
      const challenge = await secondStepRecoveryChallenge();
      const tenantId = challenge.tenantId;
      if (!tenantId) return refuse(recoveryCopy.unavailable);
      if (challenge.codeKeys.length === 0) return refuse(recoveryCopy.none);
      // The page cannot tell which code key a typed code belongs to, so it signs the one
      // challenge with each key's derivation and sends them together: one try, not one per key.
      const signatures: CodeKeySignature[] = [];
      for (const key of challenge.codeKeys) {
        const signature = await signHexChallenge(typed, tenantId, key.version, challenge.challenge);
        if (!signature) return refuse(recoveryCopy.malformed);
        signatures.push({ codeKeyId: key.id, signature });
      }
      const { destination } = await recover(signatures);
      // Recovery's own answer opens Home's recovery view; a download return would bounce it.
      if (!followSignIn(destination)) refuse(secondStepCopy.failed);
    } catch (refused) {
      const code = refusalCode(refused);
      if (code === "SECOND_STEP_INVALID") return onExpired();
      refuse(
        code === "NOT_FOUND"
          ? recoveryCopy.none
          : code === "FACTOR_REFUSED"
            ? recoveryCopy.wrong
            : code === "RATE_LIMITED"
              ? secondStepCopy.limited
              : secondStepCopy.failed
      );
    } finally {
      setWorking(false);
    }
  }

  return (
    <>
      <StepHeading title={recoveryCopy.title} />
      {view.recoveryCode ? null : <StepNotice>{recoveryCopy.removes}</StepNotice>}
      {view.recoveryCode ? (
        <form className={journey.form} onSubmit={(event) => void submit(event)} noValidate>
          <TextField
            surface="page"
            label={recoveryCopy.label}
            hint={recoveryCopy.hint}
            name="recovery-code"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            code
            value={typed}
            error={error ?? undefined}
            onChange={(event) => {
              setTyped(event.target.value);
              setError(null);
            }}
            data-step-focus
          />
          <StepNotice>{recoveryCopy.removes}</StepNotice>
          <StepActions
            primaryType="submit"
            primary={{
              label: working ? recoveryCopy.working : recoveryCopy.primary,
              working,
              onClick: () => {},
            }}
            secondary={{ label: recoveryCopy.back, onClick: onBack }}
          />
        </form>
      ) : (
        <>
          <StepNotice>{recoveryCopy.none}</StepNotice>
          <StepActions secondary={{ label: recoveryCopy.back, onClick: onBack }} />
        </>
      )}
      {view.reset.kind === "waiting" ? <CancelResetLink /> : null}
      {view.reset.kind !== "none" ? (
        <StepActions secondary={{ label: resetStepCopy.lost, onClick: onReset }} />
      ) : null}
    </>
  );
}

/** A press this soon after the reset step appears comes before anyone could read it. */
const READ_MS = 500;

/**
 * "Lost everything?": the seven-day reset of add-sign-in-reset. `view.reset` names the state the
 * step read — startable, waiting, due or blocked — and a start or finish refreshes it.
 */
function ResetScreen({
  view,
  onBack,
  onChanged,
  onExpired,
}: {
  view: SecondStepView;
  onBack: () => void;
  onChanged: (view: SecondStepView) => void;
  onExpired: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [line, setLine] = useState<string | null>(null);
  const reset = view.reset;
  // The second click of a double click on "Lost everything?" can land on a button here.
  const openedAt = useRef(Infinity);
  useEffect(() => {
    openedAt.current = performance.now();
  }, []);
  const deliberate = (act: () => void) => () => {
    if (performance.now() - openedAt.current >= READ_MS) act();
  };

  async function start() {
    if (working) return;
    setWorking(true);
    setLine(null);
    try {
      const started = await startSignInReset();
      onChanged({ ...view, reset: { kind: "waiting", ...started } });
    } catch (error) {
      const code = refusalCode(error);
      if (code === "SECOND_STEP_INVALID") return onExpired();
      setLine(
        code === "SIGN_IN_RESET_LOCKED"
          ? resetStepCopy.locked
          : code === "SIGN_IN_RESET_UNWIRED"
            ? resetStepCopy.unwired
            : code === "SIGN_IN_RESET_BLOCKED" || code === "SIGN_IN_RESET_WAITING"
              ? null
              : code === "RATE_LIMITED"
                ? resetStepCopy.rateLimited
                : secondStepCopy.failed
      );
      if (code === "SIGN_IN_RESET_BLOCKED" || code === "SIGN_IN_RESET_WAITING") {
        // The account's state moved under the read; show the truth it just gave.
        void readSecondStep()
          .then((fresh) => onChanged(fresh))
          .catch(() => setLine(secondStepCopy.failed));
      }
    } finally {
      setWorking(false);
    }
  }

  async function finish() {
    if (working) return;
    setWorking(true);
    setLine(null);
    try {
      const { destination } = await finishSignInReset();
      if (followSignIn(destination)) return;
      setLine(secondStepCopy.failed);
    } catch (error) {
      const code = refusalCode(error);
      if (code === "SECOND_STEP_INVALID") return onExpired();
      setLine(
        code === "SIGN_IN_RESET_WAITING"
          ? resetStepCopy.waiting(reset.kind === "waiting" ? reset.dueAt : "")
          : code === "SIGN_IN_RESET_LOCKED"
            ? resetStepCopy.locked
            : code === "SIGN_IN_RESET_UNWIRED"
              ? resetStepCopy.unwired
              : code === "RATE_LIMITED"
                ? resetStepCopy.rateLimited
                : secondStepCopy.failed
      );
    } finally {
      setWorking(false);
    }
  }

  if (reset.kind === "due") {
    return (
      <>
        <StepHeading title={resetStepCopy.dueTitle} />
        <StepNotice>{resetStepCopy.dueWarn}</StepNotice>
        {line ? (
          <StepNotice attention announce>
            {line}
          </StepNotice>
        ) : null}
        <StepActions
          primary={{
            label: working ? resetStepCopy.finishing : resetStepCopy.finish,
            working,
            onClick: deliberate(() => void finish()),
          }}
          secondary={{ label: resetStepCopy.back, onClick: deliberate(onBack) }}
        />
      </>
    );
  }
  return (
    <>
      <StepHeading title={resetStepCopy.title} />
      {reset.kind === "blocked" ? (
        <StepNotice attention>{resetStepCopy.blocked(reset.until)}</StepNotice>
      ) : null}
      {reset.kind === "startable" ? <FactsCard facts={resetStepCopy.facts} /> : null}
      {reset.kind === "waiting" ? <WaitNote>{resetStepCopy.waiting(reset.dueAt)}</WaitNote> : null}
      {reset.kind === "waiting" ? <CancelResetLink /> : null}
      {line ? (
        <StepNotice attention announce>
          {line}
        </StepNotice>
      ) : null}
      <StepActions
        primary={
          reset.kind === "startable"
            ? {
                label: working ? resetStepCopy.starting : resetStepCopy.start,
                working,
                onClick: deliberate(() => void start()),
              }
            : undefined
        }
        secondary={{ label: resetStepCopy.back, onClick: deliberate(onBack) }}
      />
    </>
  );
}
