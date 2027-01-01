"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent } from "react";
import { Button, ButtonLink } from "@/components/exomem/Button";
import { TextField } from "@/components/exomem/TextField";
import {
  EXOMEM_SIGN_IN_EVENT_KEY,
  FORMER_COOKIE_PATHS,
  moveFormerCookies,
} from "@/lib/exomem-hosted/hosted-browser";
import { START_LIMITS, type StartLimit } from "@/lib/exomem/access-limits";
import { inboxProvider, inboxProviderForDomain, inboxUrl, phoneMailApp } from "@/lib/exomem/inbox";
import { currentExomemTheme, currentExomemThemeChoice } from "@/lib/exomem/theme";
import {
  breakCopy,
  failureCopy,
  limitedCopy,
  offlineCopy,
  reviewerCopy,
  sentCopy,
  startCopy,
  resendWait,
  waitInWords,
} from "./copy";
import { signInFollowTarget } from "../_factors/follow";
import { JourneyPage, type AppTile } from "./JourneyPage";
import { EmailField } from "./EmailField";
import {
  openElsewhere,
  SentLine,
  StepActions,
  StepHeading,
  StepNote,
  StepNotice,
  WaitNote,
} from "./parts";
import {
  clearCodeStep,
  parseStoredCodeStep,
  saveCodeStep,
  storedCodeStepSnapshot,
  type StoredCodeStep,
} from "./code-step-store";
import { SignInCode, type SpentCode } from "./sign-in-code-form";
import { endsWithin } from "./ends-within";
import { botCheck, ChallengeError, useBotCheck } from "./turnstile";
import { useHydrated } from "./use-hydrated";
import { useOnline } from "./use-online";
import type { PasskeyAvailability } from "../_factors/availability";
import { passkeySignInCopy } from "../_factors/copy";
import { followSignIn } from "../_factors/follow";
import { usePasskeySignIn } from "../_factors/passkey-sign-in";
import { SecondStep } from "../_factors/second-step";
import phone from "@/components/exomem/phone.module.css";
import styles from "./journey.module.css";

type StartContext =
  | { kind: "web" }
  /** An app's consent page: the reviewer sign-in binds to its request with the form nonce. */
  | { kind: "app"; app: string; nonce: string; requestLife: string };

/** The unreachable step's first wait before it reads the server again, in seconds. */
const FIRST_WAIT = 8;

type StartFlowProps = {
  context: StartContext;
  reviewerEnabled: boolean;
  /** The maintained HTTPS status page (`statusPageUrl()`); the screen always offers it. */
  statusPageUrl: string;
  /** The frame the page draws around the steps. */
  frame: { app?: AppTile };
  /** What passkeys this page may offer (`passkeyAvailability()` on the server). */
  passkeys: PasskeyAvailability;
  /** A notice to show over the form when it first appears (signed out, a spent link). */
  notice?: { text: string; attention: boolean } | null;
  focusHeading?: boolean;
  /**
   * An address the person typed on the page before this one: the flow opens on its code step and
   * sends at once.
   */
  handedAddress?: string | null;
};

type StartOutcome =
  | { kind: "sent"; retryAfterSeconds: number; limitedBy: StartLimit | null; codeInDoubt: boolean }
  | { kind: "challenge_failed" | "invalid_email" | "failed" };

/**
 * The last request got no answer: the person went on without it, or it took too long. The server
 * may have sent its email all the same, and only the answer brings the cookie that the code needs.
 */
let codeInDoubt = false;

/**
 * POST /api/evermatter/access/start. Every request that passes the challenge answers the
 * same 202, so the page never learns, and never says, whether the address has an
 * account. Only the challenge and the address's own shape can fail visibly.
 */
async function requestStart(
  email: string,
  turnstileToken: string,
  dropped: AbortSignal
): Promise<StartOutcome> {
  let response: Response;
  let body: { error?: unknown; retryAfterSeconds?: unknown; limitedBy?: unknown } | null;
  await moveFormerCookies(FORMER_COOKIE_PATHS.signIn);
  const time = endsWithin(15_000, dropped);
  try {
    response = await fetch("/api/evermatter/access/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        turnstileToken,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        // The page's theme, which the emails this request causes are built on.
        emailScheme: currentExomemTheme(document.documentElement),
        themeChoice: currentExomemThemeChoice(document.documentElement),
      }),
      credentials: "same-origin",
      cache: "no-store",
      signal: time.signal,
    });
    body = await response.json().catch(() => null);
  } catch {
    codeInDoubt = true;
    return { kind: "failed" };
  } finally {
    time.done();
  }
  if (
    response.status === 202 &&
    typeof body?.retryAfterSeconds === "number" &&
    Number.isInteger(body.retryAfterSeconds) &&
    body.retryAfterSeconds >= 0
  ) {
    // The limit that refused the request, or null when an email was queued for it.
    const limitedBy = START_LIMITS.find((limit) => limit === body.limitedBy) ?? null;
    if (!limitedBy) codeInDoubt = false;
    return { kind: "sent", retryAfterSeconds: body.retryAfterSeconds, limitedBy, codeInDoubt };
  }
  if (response.status === 400 && body?.error === "challenge_failed") {
    return { kind: "challenge_failed" };
  }
  if (response.status === 400 && body?.error === "invalid_email") return { kind: "invalid_email" };
  return { kind: "failed" };
}

function emailDomain(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * Start with your email, check your email, and the reviewer sign-in beside them. A tab that
 * already asked for an email whose code can still work opens on the code step again
 * (`code-step-store.ts`). The stored step is read after hydration, so the server and the first
 * client render agree, and the steps mount again once with what the tab kept.
 */
export function StartFlow(props: StartFlowProps) {
  // The decision is made once per mount, after hydration: the stored step changes as the steps
  // save it, and its expiry depends on the clock, so a fresh read on a later render would remount
  // the steps. A state initialiser alone would read storage in the first client render, which
  // must match the server's.
  const hydrated = useHydrated();
  const formNonce = props.context.kind === "app" ? props.context.nonce : null;
  const [decision, setDecision] = useState<{ restored: StoredCodeStep | null } | null>(null);
  if (hydrated && decision === null) {
    // A new address replaces the step this tab kept for an earlier one.
    const step = props.handedAddress ? null : parseStoredCodeStep(storedCodeStepSnapshot());
    setDecision({ restored: step && step.formNonce === formNonce ? step : null });
  }
  const restored = decision?.restored ?? null;
  return <StartSteps key={restored ? "restored" : "fresh"} {...props} restored={restored} />;
}

function StartSteps({
  context,
  reviewerEnabled,
  statusPageUrl,
  frame,
  passkeys,
  notice,
  focusHeading = false,
  handedAddress = null,
  restored,
}: StartFlowProps & { restored: StoredCodeStep | null }) {
  const [step, setStep] = useState<
    "form" | "sent" | "limited" | "reviewer" | "unreachable" | "second"
  >(restored || handedAddress ? "sent" : "form");
  const online = useOnline();
  const [retryIn, setRetryIn] = useState(FIRST_WAIT);
  // A restored code step takes the focus as a fresh one does, so typing goes straight to the field.
  const [focusStep, setFocusStep] = useState(focusHeading || step === "sent");
  const [email, setEmail] = useState(restored?.email ?? handedAddress ?? "");
  // The address of the code step: where the email goes or went.
  const [sentEmail, setSentEmail] = useState(restored?.email ?? handedAddress ?? "");
  const [discoveredProvider, setDiscoveredProvider] = useState<{
    domain: string;
    id: string | null;
  } | null>(null);
  const requestVersion = useRef(0);
  /** The request for an email that runs. Nobody waits for a dropped one, so nothing is said of it. */
  const request = useRef<AbortController | null>(null);
  const discovery = useRef<AbortController | null>(null);
  const [sentVersion, setSentVersion] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const focusEmail = useRef(false);
  const [sending, setSending] = useState(handedAddress !== null);
  const [failure, setFailure] = useState<"challenge" | "invalidEmail" | null>(null);
  const [shownNotice, setShownNotice] = useState(notice ?? null);
  const [retryAt, setRetryAt] = useState(restored?.retryAt ?? 0);
  // When this window's latest email was asked for: the code it carries works for a fixed time from then.
  const [sentAt, setSentAt] = useState<number | null>(restored?.sentAt ?? null);
  // The code step opens with the press, and the server has not said yet that an email goes out.
  const opening = step === "sent" && sentAt === null;
  const [spent, setSpent] = useState<SpentCode | null>(null);
  // Why the last request sent nothing, and what to do; read only on the limited step.
  const [limited, setLimited] = useState({ title: "", lede: "" });
  // The countdown's clock; the timer below moves it to the present within a second.
  const [now, setNow] = useState(restored?.sentAt ?? 0);
  const resendButton = useRef<HTMLButtonElement>(null);
  // It takes room only while Cloudflare wants a click.
  const { place, asking } = useBotCheck(step !== "reviewer" && step !== "second");
  const challenge = (
    <div className={asking ? styles.challengeShown : styles.challenge}>
      {asking ? <StepNote announce>{sentCopy.oneClick}</StepNote> : null}
      <div ref={place} />
    </div>
  );

  const waitLeft = retryAt - now;
  const resendLabel = sending
    ? sentCopy.sending
    : waitLeft > 0
      ? sentCopy.resendIn(resendWait(waitLeft / 1000))
      : sentCopy.resend;
  const formNonce = context.kind === "app" ? context.nonce : undefined;
  const sentDomain = emailDomain(sentEmail);
  const discovered = discoveredProvider?.domain === sentDomain ? discoveredProvider : null;
  const provider = inboxProviderForDomain(sentDomain) ?? inboxProvider(discovered?.id ?? null);
  const inbox = inboxUrl(provider?.id ?? null, sentEmail);
  // Once the lookup finds no provider, a phone opens its own mail app. The sent step renders
  // only after a send in this browser, so the server never reads navigator here.
  const mailApp =
    step === "sent" && discovered && !provider ? phoneMailApp(navigator.userAgent) : null;
  const inboxAction =
    provider && inbox
      ? { href: inbox, label: `Open ${provider.name} ↗`, newTab: true }
      : mailApp
        ? { href: mailApp, label: "Open your email app ↗", newTab: false }
        : null;
  useEffect(() => {
    if (step === "form" && focusEmail.current) {
      form.current?.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
      focusEmail.current = false;
    }
  }, [step]);
  useEffect(
    () => () => {
      requestVersion.current += 1;
      request.current?.abort();
      discovery.current?.abort();
    },
    []
  );

  /** Looks up the inbox while the email sends, for the button of the code step. */
  function discoverInbox(address: string) {
    const domain = emailDomain(address);
    if (inboxProviderForDomain(domain)) return;
    discovery.current?.abort();
    const controller = new AbortController();
    discovery.current = controller;
    fetch(`/api/evermatter/access/inbox?domain=${encodeURIComponent(domain)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (!controller.signal.aborted)
          setDiscoveredProvider({
            domain,
            id:
              inboxProvider(typeof body?.providerId === "string" ? body.providerId : null)?.id ??
              null,
          });
      })
      // A failed lookup settles as unknown; the inbox button is only a shortcut.
      .catch(() => {
        if (!controller.signal.aborted) setDiscoveredProvider({ domain, id: null });
      });
  }
  useEffect(() => {
    if ((step !== "sent" && step !== "limited") || opening) return;
    const version = requestVersion.current;
    const controller = new AbortController();
    // The session cookie belongs to the browser that redeems the link, so this tab can only
    // move on after a sign-in in this browser. It checks when the step opens, when another
    // tab announces a sign-in, and when the person returns to it; it never polls, so a
    // forgotten tab costs nothing.
    let checking = false;
    let again = false;
    async function check() {
      if (controller.signal.aborted) return;
      if (checking) {
        again = true;
        return;
      }
      checking = true;
      const time = endsWithin(10_000, controller.signal);
      try {
        const response = await fetch("/api/evermatter/access/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedEmail: sentEmail, ...(formNonce ? { formNonce } : {}) }),
          credentials: "same-origin",
          cache: "no-store",
          signal: time.signal,
        });
        const body = response.ok ? await response.json() : null;
        if (
          !controller.signal.aborted &&
          version === requestVersion.current &&
          body?.authenticated === true &&
          followSignIn(typeof body.destination === "string" ? body.destination : "")
        ) {
          return;
        }
      } catch {
        /* A later authoritative read can recover a missed tab notification. */
      } finally {
        time.done();
        checking = false;
      }
      if (again) {
        again = false;
        void check();
      }
    }
    const wake = (event: StorageEvent) => {
      if (event.key === EXOMEM_SIGN_IN_EVENT_KEY) void check();
    };
    const resume = () => {
      if (document.visibilityState === "visible" && !checking) void check();
    };
    window.addEventListener("storage", wake);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    void check();
    return () => {
      controller.abort();
      window.removeEventListener("storage", wake);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [step, opening, sentEmail, formNonce, sentVersion]);
  useEffect(() => {
    // While the person's own retry runs, its answer decides the step.
    if (step !== "unreachable" || sending) return;
    let active = true;
    let timer = 0;
    let delay = FIRST_WAIT;
    let remaining = delay;
    const tick = async () => {
      remaining -= 1;
      if (remaining <= 0) {
        try {
          const response = await fetch("/healthz", {
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
          });
          const body = await response.json();
          if (active && response.ok && body?.ok === true) {
            setFocusStep(true);
            setStep("form");
            setFailure(null);
            return;
          }
        } catch {
          /* The next bounded read can recover the form. */
        }
        delay = Math.min(60, delay * 2);
        remaining = delay;
      }
      if (active) {
        setRetryIn(remaining);
        timer = window.setTimeout(tick, 1000);
      }
    };
    timer = window.setTimeout(tick, 1000);
    // A connection that comes back is worth a read at once, and short waits again if it fails.
    const back = () => {
      delay = FIRST_WAIT;
      remaining = 1;
    };
    window.addEventListener("online", back);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("online", back);
    };
  }, [step, sending]);
  // Once no code can work here, the field goes and the focus moves to the way on: a new email.
  useEffect(() => {
    if (spent !== null) resendButton.current?.focus();
  }, [spent]);
  useEffect(() => {
    if ((step !== "sent" && step !== "limited") || opening || sending) return;
    // The person can ask again now: the check for that begins before the press.
    if (waitLeft <= 0) return botCheck.prepare();
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(1000, waitLeft));
    return () => window.clearTimeout(timer);
  }, [step, waitLeft, opening, sending]);

  /** From the form: the code step opens with the press, and the check and the send run behind it. */
  function open() {
    if (sending) return;
    setSentEmail(email);
    setSentAt(null);
    setRetryAt(0);
    setFailure(null);
    setFocusStep(true);
    setStep("sent");
    void send(true);
  }

  /** `opens`: the code step has opened for this request, and closes when nothing was sent. */
  async function send(opens = false) {
    if (sending && !opens) return;
    const version = ++requestVersion.current;
    const address = email;
    setSending(true);
    setRetryIn(FIRST_WAIT);
    discoverInbox(address);
    let outcome: StartOutcome;
    try {
      const token = await botCheck.token();
      if (version !== requestVersion.current) return;
      const controller = new AbortController();
      request.current = controller;
      outcome = await requestStart(address, token, controller.signal);
    } catch (error) {
      outcome = { kind: error instanceof ChallengeError ? "challenge_failed" : "failed" };
    }
    if (version !== requestVersion.current) return;
    setSending(false);
    if (outcome.kind === "sent") {
      setFailure(null);
      setSentEmail(address);
      // A new email starts the code again. What was typed while the first one went out stays.
      if (!opens) setSentVersion(version);
      const at = Date.now();
      setRetryAt(at + outcome.retryAfterSeconds * 1000);
      setNow(at);
      if (!outcome.limitedBy) {
        setSentAt(at);
        saveCodeStep({
          email: address,
          sentAt: at,
          retryAt: at + outcome.retryAfterSeconds * 1000,
          formNonce: formNonce ?? null,
          tries: 0,
        });
      }
      setShownNotice(null);
      setFocusStep(true);
      if (outcome.limitedBy) {
        const lede = outcome.codeInDoubt ? limitedCopy.ledeCodeInDoubt : limitedCopy.lede;
        setLimited({ title: limitedCopy.title[outcome.limitedBy], lede: lede[outcome.limitedBy] });
      }
      setStep(outcome.limitedBy ? "limited" : "sent");
      return;
    }
    // Both steps hold the widget, so retry failures can keep the control focused.
    if (outcome.kind === "failed") {
      setFailure(null);
      setFocusStep(true);
      setStep("unreachable");
    } else {
      setFailure(outcome.kind === "invalid_email" ? "invalidEmail" : "challenge");
      if (!opens) {
        setSentVersion(version);
        return;
      }
      // Back to the form with the address in it. A refused address is what to fix, so the cursor
      // goes there; else the step says what happened.
      focusEmail.current = outcome.kind === "invalid_email";
      setFocusStep(outcome.kind !== "invalid_email");
      setStep("form");
    }
  }

  // The stored code step stays until a new code replaces it: a refused request leaves the old code good.
  const sendHanded = useEffectEvent(() => void send(true));
  useEffect(() => {
    if (!handedAddress) return;
    // A turn later: an effect that React only rehearses then sends nothing.
    const timer = window.setTimeout(() => sendHanded(), 0);
    return () => window.clearTimeout(timer);
  }, [handedAddress]);

  function changeAddress() {
    clearCodeStep();
    requestVersion.current += 1;
    // Its late answer would replace the cookie that the code of the next email needs.
    request.current?.abort();
    focusEmail.current = true;
    setSending(false);
    setFailure(null);
    setFocusStep(false);
    setStep("form");
  }

  const heading = context.kind === "web" ? startCopy.web : startCopy.app(context.app);
  const passkey = usePasskeySignIn({
    enabled: passkeys.signIn && step === "form",
    formNonce: formNonce ?? null,
  });

  /**
   * What stopped the last attempt to sign in, for the notice over the field. Asking for an email
   * clears what a passkey said, so a passkey that says something came last.
   */
  const trouble = passkey.message ?? (failure === "challenge" ? failureCopy.challenge : null);

  if (step === "second") {
    return <SecondStep passkeysHere={passkeys.here} app={frame.app} onRestart={changeAddress} />;
  }

  if (step === "reviewer") {
    return (
      <ReviewerSignIn
        context={context}
        frame={frame}
        onBack={() => {
          setFailure(null);
          setFocusStep(true);
          setStep("form");
        }}
      />
    );
  }

  return (
    <JourneyPage
      kind={step === "unreachable" ? "stop" : "live"}
      app={frame.app}
      stepKey={step}
      focusHeading={focusStep}
    >
      {step === "unreachable" ? (
        <>
          <StepHeading
            title={online ? "We can’t reach Evermatter" : offlineCopy.title}
            lede={
              online
                ? "Your connection or our server stopped answering. Nothing you did is lost."
                : offlineCopy.lede
            }
          />
          {challenge}
          {failure ? (
            <StepNotice attention announce>
              {failureCopy[failure]}
            </StepNotice>
          ) : null}
          {online ? (
            <StepNote>
              {/* Both take as many lines, so the button holds still under a press. */}
              {sending ? "Trying again now. " : `Trying again in ${retryIn}\u00a0s. `}
              If it keeps happening, our status page says why.
            </StepNote>
          ) : (
            <WaitNote>{offlineCopy.waiting}</WaitNote>
          )}
          <StepActions
            primary={{
              label: sending ? "Trying…" : "Try now",
              working: sending,
              onClick: () => void send(),
            }}
            secondary={{
              label: breakCopy.connectError.statusPage,
              onClick: () => openElsewhere(statusPageUrl),
            }}
          />
        </>
      ) : step === "limited" ? (
        <>
          <StepHeading title={limited.title} lede={limited.lede} />
          {failure ? (
            <StepNotice attention announce>
              {failureCopy[failure]}
            </StepNotice>
          ) : (
            <StepNote>
              {waitLeft > 0
                ? limitedCopy.wait(waitInWords(Math.ceil(waitLeft / 1000)))
                : limitedCopy.nowAllowed}
            </StepNote>
          )}
          <SignInCode
            key={sentVersion}
            formNonce={formNonce}
            sentAt={null}
            onSecondStep={() => setStep("second")}
          />
          {challenge}
          <StepActions
            primary={{
              label: resendLabel,
              working: sending,
              disabled: waitLeft > 0,
              countdown: true,
              bordered: true,
              onClick: () => void send(),
            }}
            secondary={{ label: sentCopy.differentEmail, onClick: changeAddress }}
          />
        </>
      ) : step === "sent" ? (
        <>
          <StepHeading
            title={context.kind === "app" ? sentCopy.titleForApp(context.app) : sentCopy.title}
          />
          <SentLine email={sentEmail} sending={opening} onChange={changeAddress} />
          {challenge}
          <SignInCode
            key={sentVersion}
            formNonce={formNonce}
            waiting={opening}
            hint={sentCopy.spam}
            sentAt={sentAt}
            onSpent={setSpent}
            onSecondStep={() => setStep("second")}
          />
          {failure ? (
            <StepNotice attention announce>
              {failureCopy[failure]}
            </StepNotice>
          ) : null}
          <div className={styles.actions}>
            {inboxAction && spent === null ? (
              <div className={styles.primary}>
                {/* A web inbox opens in a new tab. The phone's mail app opens from this tab,
                    which keeps the code step open behind it. */}
                <ButtonLink
                  variant="primary"
                  size="step"
                  href={inboxAction.href}
                  {...(inboxAction.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                >
                  {inboxAction.label}
                </ButtonLink>
              </div>
            ) : null}
            <div className={styles.primary}>
              {/* Once the field is gone, the button takes the focus, so it stays focusable while
                  its countdown runs and does nothing until it ends. */}
              <Button
                ref={resendButton}
                // Once no code can work here, a new email is the step's main action.
                variant={spent === null ? "secondary" : "primary"}
                size="step"
                disabled={spent === null && waitLeft > 0}
                aria-disabled={spent !== null && waitLeft > 0 ? true : undefined}
                countdown
                working={sending}
                onClick={() => {
                  if (waitLeft <= 0) void send();
                }}
              >
                {resendLabel}
              </Button>
            </div>
            {spent !== null ? (
              <Button variant="ghost" size="step" onClick={changeAddress}>
                {sentCopy.differentEmail}
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <StepHeading title={heading.title} lede={trouble === null ? heading.lede : undefined} />
          {trouble !== null ? (
            <StepNotice attention announce>
              {trouble}
            </StepNotice>
          ) : shownNotice ? (
            <StepNotice attention={shownNotice.attention}>{shownNotice.text}</StepNotice>
          ) : null}
          <EmailField
            form={form}
            value={email}
            onChange={(value) => {
              setEmail(value);
              setFailure(null);
              botCheck.prepare();
            }}
            onTouch={() => botCheck.prepare()}
            onSubmit={() => {
              passkey.clearMessage();
              open();
            }}
            refused={failure === "invalidEmail"}
            // With passkeys on, the field's autofill also lists saved passkeys (decision 2).
            autoComplete={passkey.offered ? "username webauthn" : "email"}
          >
            <Button variant="primary" size="step" type="submit">
              {heading.primary}
            </Button>
          </EmailField>
          {passkey.offered ? (
            <>
              <span className={styles.or}>{startCopy.or}</span>
              <div className={styles.primary}>
                <Button
                  size="step"
                  working={passkey.working}
                  onClick={() => {
                    setFailure(null);
                    void passkey.signInWithButton();
                  }}
                >
                  {passkey.working ? passkeySignInCopy.working : passkeySignInCopy.button}
                </Button>
              </div>
            </>
          ) : null}
          {reviewerEnabled ? (
            <button
              type="button"
              className={`${styles.stepLink} ${phone.hitArea}`}
              onClick={() => {
                setFailure(null);
                setStep("reviewer");
              }}
            >
              {startCopy.reviewerLink}
            </button>
          ) : null}
        </>
      )}
    </JourneyPage>
  );
}

/**
 * App-directory reviewers sign in with the username and password from the submission.
 * One generic failure, which never says which part was wrong.
 */
function ReviewerSignIn({
  context,
  frame,
  onBack,
}: {
  context: StartContext;
  frame: StartFlowProps["frame"];
  onBack: () => void;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  // Each failed attempt is announced, even when the notice reads the same.
  const [failures, setFailures] = useState(0);
  const failureId = useId();

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!event.currentTarget.checkValidity()) {
      event.currentTarget.querySelector<HTMLInputElement>("input:invalid")?.focus();
      return;
    }
    if (submitting) return;
    setSubmitting(true);
    let destination: string | null = null;
    try {
      const response = await fetch("/api/evermatter/access/reviewer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          context.kind === "app"
            ? { username, password, nonce: context.nonce }
            : { username, password }
        ),
        credentials: "same-origin",
        cache: "no-store",
      });
      const body = (await response.json().catch(() => null)) as { destination?: unknown } | null;
      if (response.ok && typeof body?.destination === "string")
        destination = signInFollowTarget(body.destination);
    } catch {
      destination = null;
    }
    if (destination) {
      // A completed sign-in replaces its own page, as every other completion does.
      window.location.replace(destination);
      return;
    }
    setFailed(true);
    setFailures((count) => count + 1);
    setSubmitting(false);
  }

  const failure =
    context.kind === "app"
      ? reviewerCopy.failedInApp(context.app, context.requestLife)
      : reviewerCopy.failedOnWeb;
  return (
    <JourneyPage kind="live" app={frame.app} stepKey="reviewer" focusHeading announceKey={failures}>
      <StepHeading title={reviewerCopy.title} lede={reviewerCopy.lede} />
      {/* The notice stays until the next answer, so the fields hold still. */}
      <StepNotice attention announce visible={failed} id={failureId}>
        {failure}
      </StepNotice>
      <form className={styles.form} onSubmit={signIn} noValidate>
        <div className={styles.fields}>
          <TextField
            surface="page"
            label={reviewerCopy.username}
            autoComplete="username"
            spellCheck={false}
            required
            code
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
          <TextField
            surface="page"
            label={reviewerCopy.password}
            type="password"
            autoComplete="current-password"
            required
            value={password}
            invalid={failed}
            aria-describedby={failed ? failureId : undefined}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        <StepActions
          primaryType="submit"
          primary={{ label: reviewerCopy.primary, working: submitting, onClick: () => {} }}
        />
      </form>
      <StepNote>{reviewerCopy.note}</StepNote>
      <StepActions secondary={{ label: reviewerCopy.back, onClick: onBack }} />
    </JourneyPage>
  );
}
