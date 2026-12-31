"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import { Button } from "@/components/exomem/Button";
import { CodeSlots } from "@/components/exomem/CodeSlots";
import { Modal } from "@/components/exomem/Modal";
import { TextField } from "@/components/exomem/TextField";
import { serverRefused } from "@/lib/exomem-hosted/hosted-browser";
import type { PasskeyView } from "@/lib/exomem-hosted/passkeys";
import type { CeremonyProof } from "@/lib/exomem/ceremony-protocol";
import { lockCopy } from "../_lock/copy";
import { useLockGate } from "../_lock/use-lock-gate";
import { useHeldRoot } from "../_lock/held-root";
import type { FactorCeremony, LockedFactorProof } from "../_lock/locked-removal";
import home from "../home/home.module.css";
import {
  authenticate,
  CeremonyError,
  register,
  sendAssertion,
  signalUnknownCredential,
  useWebAuthnRuns,
} from "./ceremony";
import { codeKeyFor, mintCode, sameCode, signSessionChallenge } from "./codes";
import { cardCopy, flowCopy, recoveryCopy, recoveryHomeCopy } from "./copy";
import { focusElement, useFocusWhenFree } from "./focus";
import {
  addCodeKey,
  checkApp,
  checkOptions,
  checkPasskey,
  confirmApp,
  passEmailCheck,
  readFactors,
  proveCodeInRecovery,
  recoverySessionChallenge,
  refusalCode,
  registrationOptions,
  removeApp,
  removePasskey,
  renamePasskey,
  replaceCodeKeys,
  revokeCodeKey,
  savePasskey,
  sendEmailCheck,
  startApp,
  type AppEnrolment,
  type CodeKeySignature,
  type CodeKeyInput,
  type PasskeyKind,
  type SecurityCard,
} from "./factor-api";
import {
  codeProofNeeded,
  hasFactor,
  isLastFactor,
  nextCodeKeyVersion,
  proofNeeded,
  recoveryCodeNeeded,
} from "./factor-logic";
import { QrCode } from "./qr-code";
import styles from "./factors.module.css";

// Loaded on first use: the lock's unlock code stays out of Home's first load.
const LockedFactorGate = dynamic(() =>
  import("../_lock/locked-removal").then((module) => module.LockedFactorGate)
);

export type FactorTask =
  | { op: "add_passkey"; kind: PasskeyKind }
  | { op: "add_app" }
  | { op: "rename_passkey"; passkey: PasskeyView }
  | { op: "remove_passkey"; passkey: PasskeyView }
  | { op: "remove_app" }
  | { op: "replace_recovery" }
  | { op: "add_contact" }
  | { op: "remove_contact"; codeKeyId: string };

/** What the flow has already settled with the person; the next step follows from it. */
type Settled = {
  confirmed: boolean;
  codeProved: boolean;
  checked: boolean;
  mailboxed: boolean;
  /** The server asked for a proof the card did not show (a used sign-in proof, say). */
  needCheck: boolean;
  needMailbox: boolean;
  needCode: boolean;
  minted: string | null;
  codeKey: CodeKeyInput | null;
  /** The server refused a change sent without a proof: the lock is on after all. */
  needLock: boolean;
  /** The tab holds the cell's root, so the app added under the lock can sign its confirm. */
  unlocked: boolean;
};

type Step =
  | { kind: "confirm" }
  | { kind: "code_proof" }
  | { kind: "check" }
  | { kind: "mailbox" }
  | { kind: "show_code"; code: string }
  | { kind: "type_code"; code: string }
  | { kind: "working" }
  | { kind: "unlock" }
  | { kind: "app"; enrolment: AppEnrolment }
  | { kind: "named"; passkeyId: string; passkeyKind: PasskeyKind; firstFactor: boolean }
  | { kind: "rename" }
  | { kind: "app_added"; firstFactor: boolean }
  | { kind: "failed"; message: string; retry: boolean };

const NOTHING_SETTLED: Settled = {
  confirmed: false,
  codeProved: false,
  checked: false,
  mailboxed: false,
  needCheck: false,
  needMailbox: false,
  needCode: false,
  minted: null,
  codeKey: null,
  needLock: false,
  unlocked: false,
};

function adds(task: FactorTask): boolean {
  return task.op === "add_passkey" || task.op === "add_app";
}

function codeKind(task: FactorTask): CodeKeyInput["kind"] {
  return task.op === "add_contact" ? "contact" : "recovery";
}

/**
 * Moves the focus into a dialog step that replaced the last one's controls: to its field, else
 * its first button, else the dialog's title. Focus already inside the step (an autoFocus field)
 * stays.
 */
function focusStep(root: HTMLElement | null) {
  if (!root || root.contains(document.activeElement)) return;
  const target =
    root.querySelector<HTMLElement>("[data-step-focus]") ??
    root.querySelector<HTMLElement>("input") ??
    root.querySelector<HTMLElement>("button:not(:disabled)") ??
    root.closest("dialog")?.querySelector<HTMLElement>("h2");
  focusElement(target ?? null);
}

/**
 * The removal's ceremony when it needs the cell's proof: removing a passkey or a confirmed app
 * under the lock. An unconfirmed app is no factor, and the server cancels it without a proof.
 */
function lockedRemoval(task: FactorTask, card: SecurityCard): FactorCeremony | null {
  if (task.op === "remove_passkey") {
    return {
      operation: "revokePasskey",
      arguments: { credentialId: task.passkey.credentialId },
    };
  }
  const app = card.authenticatorApp;
  if (task.op === "remove_app" && app && app.state !== "unconfirmed") {
    return { operation: "removeApp", arguments: { appId: app.id } };
  }
  return null;
}

/**
 * An app an owner adds under the lock: its confirm carries the cell's proof in place of the factor
 * check, so the owner unlocks first. A recovery session holds no unlock and keeps its own checks.
 */
function lockedAdd(task: FactorTask, card: SecurityCard, settled: Settled, lockOn: boolean) {
  return task.op === "add_app" && card.session === "owner" && (lockOn || settled.needLock);
}

/** The step that comes next, from the card and what the person has done so far. */
function nextStep(task: FactorTask, card: SecurityCard, settled: Settled, lockOn: boolean): Step {
  const asksFirst =
    task.op === "remove_passkey" ||
    task.op === "remove_app" ||
    task.op === "replace_recovery" ||
    task.op === "remove_contact";
  if (asksFirst && !settled.confirmed) return { kind: "confirm" };
  // Under the lock the cell's proof replaces the factor check: the unlock is the check.
  if ((lockOn || settled.needLock) && lockedRemoval(task, card)) return { kind: "unlock" };
  const underLock = lockedAdd(task, card, settled, lockOn);
  if (underLock && !settled.unlocked) return { kind: "unlock" };
  if (task.op === "rename_passkey") return { kind: "rename" };
  if (adds(task) && codeProofNeeded(card) && !settled.codeProved) return { kind: "code_proof" };
  const proof = underLock ? null : proofNeeded(card, Date.now());
  if ((proof === "factor_check" || settled.needCheck) && !settled.checked) return { kind: "check" };
  if ((proof === "mailbox" || settled.needMailbox) && !settled.mailboxed)
    return { kind: "mailbox" };
  const needsCode =
    (adds(task) && (recoveryCodeNeeded(card) || settled.needCode)) ||
    task.op === "replace_recovery" ||
    task.op === "add_contact";
  if (needsCode && !settled.codeKey)
    return { kind: "show_code", code: settled.minted ?? mintCode() };
  return { kind: "working" };
}

function taskTitle(task: FactorTask): string {
  switch (task.op) {
    case "add_passkey":
      return task.kind === "security_key" ? flowCopy.securityKeyTitle : flowCopy.passkeyTitle;
    case "add_app":
      return flowCopy.appTitle;
    case "rename_passkey":
      return flowCopy.renameTitle;
    case "remove_passkey":
      return flowCopy.removeTitle(task.passkey.name);
    case "remove_app":
      return flowCopy.removeAppTitle;
    case "replace_recovery":
      return flowCopy.replaceCodeTitle;
    case "add_contact":
      return flowCopy.contactTitle;
    case "remove_contact":
      return flowCopy.removeContactTitle;
  }
}

/**
 * One factor change on Home, as a dialog: the person confirms what it removes, proves what the
 * server will ask for (a recovery session's code, a factor check or the emailed check code),
 * saves a new code when one is due, then runs the ceremony. A refusal that names a missing proof
 * asks for it and runs the change again.
 */
export function FactorFlow({
  task,
  card,
  tenantId,
  email,
  passkeysOffered,
  lockOn,
  onChanged,
  onRecovered,
  onClose,
  onSignedOut,
}: {
  task: FactorTask;
  card: SecurityCard;
  /** The account the codes derive for; null when the page could not read it. */
  tenantId: string | null;
  email: string | null;
  passkeysOffered: boolean;
  /** The tenant lock is on: removing a passkey or the app needs the cell's proof. */
  lockOn: boolean;
  /**
   * Reads the card again after a change; resolves with the new card, or null when the read failed.
   * After an "open" outcome the server may still save the change, so the card can lack it.
   */
  onChanged: (outcome?: "settled" | "open") => Promise<SecurityCard | null>;
  /** A recovery session's first factor created an owner session. */
  onRecovered: () => void;
  onClose: () => void;
  /** The session ended: the page goes to sign-in. */
  onSignedOut: () => void;
}) {
  const [step, setStep] = useState<Step>(() => nextStep(task, card, NOTHING_SETTLED, lockOn));
  /** The person saved a new code in this flow, which counts only once the flow is through. */
  const [codeSaved, setCodeSaved] = useState(false);
  const [held] = useHeldRoot();
  const gate = useLockGate(onClose);
  const ran = useRef(false);
  const removalSent = useRef(false);
  // What the person settled lives in a ref: each change of it also sets the step, which renders.
  const latest = useRef({ settled: NOTHING_SETTLED, card });
  useEffect(() => {
    latest.current.card = card;
  }, [card]);

  // A recovery session's first factor ends it, and a lost reply can hide that. The card tells.
  const recovering = useRef(card.session === "recovery");
  const unread = useRef(false);

  /** Reads the card after a save whose outcome is open; until that works, the next try reads first. */
  async function readOutcome(outcome: "settled" | "open") {
    const fresh = await onChanged(outcome);
    unread.current = !fresh;
    return { fresh, home: recovering.current && fresh?.session === "owner" };
  }

  /** After a lost answer to a new method: the card does not hold it, or could not be read. */
  function showUnsettled(fresh: SecurityCard | null) {
    const notYet = latest.current.settled.codeKey
      ? lockCopy.newCodeNotConfirmed
      : lockCopy.notSavedYet;
    setStep({ kind: "failed", message: fresh ? notYet : lockCopy.lostReply, retry: true });
  }

  /** Closes this dialog, unless the person did that already and has another one open. */
  function leave() {
    if (gate.active()) onClose();
  }

  const codeLost = useRef(false);
  /** The confirmation of an app that got no clear answer. */
  const lostApp = useRef<{ id: string; firstFactor: boolean } | null>(null);
  function showAddedApp(fresh: SecurityCard) {
    const app = fresh.authenticatorApp;
    // The card lists an app that still waits for its confirmation too.
    if (!app?.confirmedAt || app.id !== lostApp.current?.id) return false;
    setStep({ kind: "app_added", firstFactor: lostApp.current.firstFactor });
    return true;
  }

  function settle(change: Partial<Settled>) {
    const next = { ...latest.current.settled, ...change };
    latest.current.settled = next;
    setStep(nextStep(task, latest.current.card, next, lockOn));
  }

  /** `lockText` is the lock's own words for a refusal the unlock gate reports, when it has them. */
  function fail(error: unknown, lockText: string | null = null) {
    const code = refusalCode(error);
    if (code === "EXOMEM_SESSION_INVALID" || code === "RECOVERY_SESSION_INVALID")
      return onSignedOut();
    if (lockText) return setStep({ kind: "failed", message: lockText, retry: true });
    if (error instanceof CeremonyError) {
      if (error.failure === "aborted") return leave();
      return setStep({
        kind: "failed",
        message:
          error.failure === "duplicate"
            ? flowCopy.duplicate
            : error.failure === "unavailable"
              ? cardCopy.passkeysUnavailable
              : flowCopy.passkeyStopped,
        retry: error.failure !== "duplicate" && error.failure !== "unavailable",
      });
    }
    if (code === "SESSION_CHECKS_SPENT")
      return setStep({ kind: "failed", message: flowCopy.checksSpent, retry: false });
    if (code === "CODE_KEY_CHANGE_REFUSED")
      return setStep({
        kind: "failed",
        // The code whose answer was lost can be the one that is in the way.
        message: codeLost.current ? lockCopy.newCodeNotConfirmed : flowCopy.codeChangeRefused,
        retry: false,
      });
    if (
      code === "FACTOR_LIMIT_REACHED" ||
      code === "PASSKEYS_UNAVAILABLE" ||
      code === "AUTHENTICATOR_LOCKED"
    ) {
      return setStep({ kind: "failed", message: (error as Error).message, retry: false });
    }
    setStep({ kind: "failed", message: flowCopy.failed, retry: true });
  }

  /** The server named a proof the card did not show: ask for it, then run the change again. */
  function askForMissingProof(error: unknown): boolean {
    const code = refusalCode(error);
    if (code === "MAILBOX_PROOF_REQUIRED") {
      settle({ needMailbox: true, mailboxed: false });
      return true;
    }
    if (code === "FACTOR_CHECK_REQUIRED") {
      // A recovery session answers this when the code is still to be proved.
      settle(
        card.session === "recovery" ? { codeProved: false } : { needCheck: true, checked: false }
      );
      return true;
    }
    if (code === "RECOVERY_CODE_REQUIRED") {
      settle({ needCode: true, codeKey: null });
      return true;
    }
    return false;
  }

  /** A code key for the minted code at the next free version, above `after`. */
  async function keyFor(after: number): Promise<CodeKeyInput | null> {
    const code = latest.current.settled.minted;
    if (!code || !tenantId) return null;
    return codeKeyFor(
      code,
      tenantId,
      codeKind(task),
      nextCodeKeyVersion(latest.current.card, after)
    );
  }

  /**
   * Runs a code-key change; a version the server refuses as taken (a revoked key keeps its
   * version, and the card lists only active keys) is retried at the next one. The code the
   * person saved does not depend on the version.
   */
  async function withFreeVersion<T>(
    run: (key: CodeKeyInput) => Promise<T>,
    first: CodeKeyInput
  ): Promise<T> {
    let key = first;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run(key);
      } catch (error) {
        if (refusalCode(error) !== "CODE_KEY_CHANGE_REFUSED" || attempt >= 3) throw error;
        const next = await keyFor(key.version);
        if (!next) throw error;
        key = next;
      }
    }
  }

  async function finish(recovered: boolean) {
    if (recovered) return onRecovered();
    await onChanged();
  }

  /**
   * Sends a change. When the reply leaves the outcome open, the card tells whether it was made. A
   * browser can send a finished request again by itself, so a refusal can leave it open too.
   */
  async function change(
    send: () => Promise<void>,
    made: (fresh: SecurityCard) => boolean,
    { notYet, rereadRefusal }: { notYet: string; rereadRefusal: boolean }
  ) {
    try {
      await send();
    } catch (error) {
      const refused = serverRefused(error);
      if (refused && !rereadRefusal) throw error;
      const fresh = await onChanged("open");
      // The person may have closed this dialog and opened another one.
      if (!gate.active()) return;
      if (fresh && made(fresh)) return onClose();
      if (refused) throw error;
      codeLost.current = latest.current.settled.codeKey !== null;
      const message = fresh ? notYet : lockCopy.lostReply;
      return setStep({ kind: "failed", message, retry: !!fresh });
    }
    await finish(false);
    leave();
  }

  /** Removes the task's passkey or app, with the cell's proof and app codes under the lock. */
  async function removeWith(lock: LockedFactorProof | null) {
    removalSent.current = true;
    if (task.op === "remove_passkey") {
      const { id } = task.passkey;
      await change(
        () => removePasskey(id, lock),
        (fresh) => !fresh.passkeys.some((key) => key.id === id),
        { notYet: lockCopy.notSavedYet, rereadRefusal: true }
      );
    } else {
      await change(
        () => removeApp(lock),
        (fresh) => !fresh.authenticatorApp,
        { notYet: lockCopy.notSavedYet, rereadRefusal: true }
      );
    }
  }

  /** Saves the minted code. The card holds no public key, so its kind and version name it. */
  async function saveCode(send: (key: CodeKeyInput) => Promise<void>) {
    let sent = latest.current.settled.codeKey!;
    await change(
      () =>
        withFreeVersion((key) => {
          sent = key;
          return send(key);
        }, sent),
      (fresh) =>
        fresh.codeKeys.some((key) => key.kind === sent.kind && key.version === sent.version),
      // A refusal can mean that another code took the version, so no read turns it into a success.
      { notYet: lockCopy.newCodeNotConfirmed, rereadRefusal: false }
    );
  }

  /**
   * The cell's proof for confirming the app under the lock, signed with the root the unlock left
   * in the tab; null with the lock off. A tab that no longer holds the root unlocks again, and
   * the flow starts a new enrolment after it ("unheld").
   */
  async function addAppProof(authenticatorId: string): Promise<CeremonyProof | null | "unheld"> {
    if (!lockedAdd(task, latest.current.card, latest.current.settled, lockOn)) return null;
    const { signWithHeldRoot } = await import("../_lock/locked-removal");
    if (!gate.active()) return "unheld";
    const proof = await signWithHeldRoot(
      { operation: "addApp", arguments: { authenticatorId } },
      held,
      gate.signal()
    );
    if (proof) return proof;
    settle({ unlocked: false });
    return "unheld";
  }

  async function run() {
    const { settled: now } = latest.current;
    try {
      if (unread.current) {
        const { fresh, home } = await readOutcome("open");
        if (home) return onRecovered();
        if (!fresh) return setStep({ kind: "failed", message: lockCopy.lostReply, retry: true });
      }
      switch (task.op) {
        case "add_passkey": {
          const options = await registrationOptions(task.kind);
          const response = await register(options);
          const save = (key: CodeKeyInput | null) =>
            savePasskey({ response, kind: task.kind, recoveryCodeKey: key });
          // Read before the card is: the new card already holds this passkey.
          const firstFactor = !hasFactor(latest.current.card);
          let passkeyId: string;
          try {
            const done = await (now.codeKey ? withFreeVersion(save, now.codeKey) : save(null));
            if (done.recovered) return onRecovered();
            passkeyId = done.passkeyId;
          } catch (error) {
            // The reply does not settle whether the server holds the passkey: it can get lost, and a
            // browser can send a finished save again. The card does.
            const refused = serverRefused(error);
            const { fresh, home } = await readOutcome(refused ? "settled" : "open");
            const saved = fresh?.passkeys.find((key) => key.credentialId === response.id);
            if (!saved) {
              if (fresh && refused && options.rp.id) {
                signalUnknownCredential(options.rp.id, response.id);
              }
              if (!home && !refused) return showUnsettled(fresh);
              if (!home) throw error;
            }
            // The save that lost its reply also ended the recovery.
            if (home || !saved) return onRecovered();
            passkeyId = saved.id;
          }
          await onChanged();
          setStep({
            kind: "named",
            passkeyId,
            passkeyKind: task.kind,
            firstFactor,
          });
          return;
        }
        case "add_app": {
          if (lostApp.current) {
            const { fresh, home } = await readOutcome("open");
            if (home) return onRecovered();
            if (fresh && showAddedApp(fresh)) return;
          }
          setStep({ kind: "app", enrolment: await startApp() });
          return;
        }
        case "remove_passkey":
        case "remove_app":
          return await removeWith(null);
        case "replace_recovery":
          return await saveCode((key) => replaceCodeKeys([key]));
        case "add_contact":
          return await saveCode(addCodeKey);
        case "remove_contact":
          return await change(
            () => revokeCodeKey(task.codeKeyId),
            (fresh) => !fresh.codeKeys.some((key) => key.id === task.codeKeyId),
            { notYet: lockCopy.notSavedYet, rereadRefusal: true }
          );
        case "rename_passkey":
          return;
      }
    } catch (error) {
      if (askForMissingProof(error)) return;
      // Sent without a proof and refused for one: the lock came on since the card was read.
      if (refusalCode(error) === "CEREMONY_PROOF_REFUSED" && lockedRemoval(task, card)) {
        settle({ needLock: true });
        return;
      }
      if (refusalCode(error) === "CEREMONY_EXPIRED") {
        // The ceremony's five minutes ran out: new options, and the person tries again.
        setStep({ kind: "failed", message: flowCopy.failed, retry: true });
        return;
      }
      fail(error);
    }
  }

  useEffect(() => {
    if (step.kind !== "working") {
      ran.current = false;
      return;
    }
    if (ran.current) return;
    ran.current = true;
    void run();
    // `run` reads the latest state through refs; it runs once per working step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  // Each step replaces the last one's controls, so the focus would fall to <body>.
  const body = useRef<HTMLDivElement>(null);
  const shownStep = useRef(step.kind);
  useLayoutEffect(() => {
    if (shownStep.current === step.kind) return;
    shownStep.current = step.kind;
    focusStep(body.current);
  }, [step.kind]);

  const title =
    step.kind === "check"
      ? flowCopy.checkTitle
      : step.kind === "mailbox"
        ? flowCopy.emailTitle
        : step.kind === "code_proof"
          ? recoveryHomeCopy.codeTitle
          : step.kind === "show_code"
            ? task.op === "add_contact"
              ? flowCopy.contactTitle
              : task.op === "replace_recovery"
                ? flowCopy.replaceTitle
                : flowCopy.saveTitle
            : step.kind === "type_code"
              ? flowCopy.typeBackTitle
              : step.kind === "named"
                ? step.passkeyKind === "security_key"
                  ? flowCopy.securityKeyAddedTitle
                  : flowCopy.addedTitle
                : step.kind === "app_added"
                  ? flowCopy.appAddedTitle
                  : taskTitle(task);

  if (step.kind === "unlock") {
    // A removal sends from inside the gate, which asks for an enrolled app's code; an app added
    // under the lock only unlocks here, and signs its confirm once the enrolment exists.
    const removal = lockedRemoval(task, card);
    return (
      <LockedFactorGate
        ceremony={removal}
        title={taskTitle(task)}
        action={flowCopy.removePrimary}
        run={removeWith}
        holds={codeSaved}
        onHeld={() => settle({ unlocked: true })}
        onStopped={(cause, error, text) => {
          if (cause === "cancelled") {
            if (!removal || removalSent.current) return onClose();
            return setStep({ kind: "failed", message: flowCopy.notRemoved, retry: true });
          }
          if (askForMissingProof(error)) return;
          fail(error, text);
        }}
      />
    );
  }

  let content: ReactNode;
  switch (step.kind) {
    case "confirm":
      content = (
        <ConfirmStep
          task={task}
          card={card}
          onConfirm={() => settle({ confirmed: true })}
          onCancel={onClose}
        />
      );
      break;
    case "code_proof":
      content = (
        <CodeProofStep
          card={card}
          tenantId={tenantId}
          onProved={() => settle({ codeProved: true })}
          onCancel={onClose}
          onSignedOut={onSignedOut}
        />
      );
      break;
    case "check":
      content = (
        <CheckStep
          card={card}
          passkeysOffered={passkeysOffered}
          onChecked={() => settle({ checked: true, needCheck: false })}
          onCancel={onClose}
          onSignedOut={onSignedOut}
        />
      );
      break;
    case "mailbox":
      content = (
        <MailboxStep
          email={email}
          onPassed={() => settle({ mailboxed: true, needMailbox: false })}
          onCancel={onClose}
          onSignedOut={onSignedOut}
        />
      );
      break;
    case "show_code":
      content = (
        <ShowCodeStep
          code={step.code}
          kind={codeKind(task)}
          warn={adds(task) || task.op === "replace_recovery"}
          onSaved={() => {
            latest.current.settled = { ...latest.current.settled, minted: step.code };
            setCodeSaved(true);
            setStep({ kind: "type_code", code: step.code });
          }}
          onCancel={onClose}
        />
      );
      break;
    case "type_code":
      content = (
        <TypeCodeStep
          code={step.code}
          kind={codeKind(task)}
          derive={() => keyFor(0)}
          onConfirmed={(codeKey) => settle({ codeKey, needCode: false })}
          onBack={() => setStep({ kind: "show_code", code: step.code })}
        />
      );
      break;
    case "working":
      content = (
        <p className={styles.status} role="status">
          {task.op === "add_passkey"
            ? task.kind === "security_key"
              ? flowCopy.securityKeyWorking
              : flowCopy.passkeyWorking
            : task.op.startsWith("remove")
              ? flowCopy.removing
              : flowCopy.checking}
        </p>
      );
      break;
    case "app":
      content = (
        <AppStep
          enrolment={step.enrolment}
          onConfirm={async (code) => {
            try {
              const authenticatorId = step.enrolment.authenticatorId;
              const proof = await addAppProof(authenticatorId);
              if (!gate.active() || proof === "unheld") return "done";
              const codeKey = latest.current.settled.codeKey;
              const confirm = (key: CodeKeyInput | null) =>
                gate.send(() => confirmApp(authenticatorId, code, key, proof));
              const done = codeKey ? await withFreeVersion(confirm, codeKey) : await confirm(null);
              if (!done || !gate.active()) return "done";
              if (done.recovered) {
                onRecovered();
                return "done";
              }
              const firstFactor = !hasFactor(latest.current.card);
              await onChanged();
              setStep({ kind: "app_added", firstFactor });
              return "done";
            } catch (error) {
              if (!gate.active()) return "done";
              // The app can be saved although the answer does not say so, and with it a recovery
              // can have ended.
              lostApp.current = {
                id: step.enrolment.authenticatorId,
                firstFactor: !hasFactor(latest.current.card),
              };
              const { fresh, home } = await readOutcome("open");
              if (!gate.active()) return "done";
              if (home) {
                onRecovered();
                return "done";
              }
              if (fresh && showAddedApp(fresh)) return "done";
              if (!serverRefused(error)) {
                showUnsettled(fresh);
                return "done";
              }
              const refused = refusalCode(error);
              if (refused === "FACTOR_REFUSED") return "wrong";
              if (refused === "CEREMONY_EXPIRED") return "expired";
              if (askForMissingProof(error)) return "done";
              // Confirmed without a proof and refused for one: the lock came on since the card was
              // read. The unlock comes first, then a new enrolment.
              if (
                refused === "CEREMONY_PROOF_REFUSED" &&
                !lockedAdd(task, card, latest.current.settled, lockOn)
              ) {
                settle({ needLock: true });
                return "done";
              }
              fail(error);
              return "done";
            }
          }}
          onRestart={() => setStep({ kind: "working" })}
          onCancel={gate.close}
          sent={gate.sent}
        />
      );
      break;
    case "named":
    case "rename":
      content = (
        <NameStep
          initial={step.kind === "rename" && task.op === "rename_passkey" ? task.passkey.name : ""}
          passkeyId={
            step.kind === "named"
              ? step.passkeyId
              : task.op === "rename_passkey"
                ? task.passkey.id
                : ""
          }
          fresh={step.kind === "named"}
          onChanged={onChanged}
          onDone={leave}
          onSignedOut={onSignedOut}
        />
      );
      break;
    case "app_added":
      content = (
        <div className={styles.dialogActions}>
          <Button variant="primary" size="dialog" onClick={onClose}>
            {flowCopy.done}
          </Button>
        </div>
      );
      break;
    case "failed":
      content = (
        <>
          <p className={`${styles.status} ${styles.statusAlert}`} role="alert">
            {step.message}
          </p>
          <div className={styles.dialogActions}>
            {step.retry ? (
              <Button
                variant="primary"
                size="dialog"
                onClick={() =>
                  setStep(nextStep(task, latest.current.card, latest.current.settled, lockOn))
                }
              >
                {flowCopy.tryAgain}
              </Button>
            ) : null}
            <Button variant="ghost" size="dialog" onClick={onClose}>
              {step.retry ? flowCopy.cancel : flowCopy.done}
            </Button>
          </div>
        </>
      );
      break;
  }

  const firstFactorAdded = (step.kind === "named" || step.kind === "app_added") && step.firstFactor;
  const ended =
    step.kind === "named" || step.kind === "app_added" || (step.kind === "failed" && !step.retry);
  return (
    <Modal
      open
      onClose={gate.close}
      title={title}
      placement="side"
      holds={step.kind === "show_code" || step.kind === "app" || (codeSaved && !ended)}
    >
      <div ref={body} className={styles.dialogBody}>
        {firstFactorAdded ? (
          <p className={home.dialogText} role="status">
            {flowCopy.othersSignedOut}
          </p>
        ) : null}
        {content}
      </div>
    </Modal>
  );
}

function ConfirmStep({
  task,
  card,
  onConfirm,
  onCancel,
}: {
  task: FactorTask;
  card: SecurityCard;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  // The dialog would focus its first button, the destructive one; Enter must not remove.
  // An effect, not autoFocus: showModal() runs after the children mount and moves the focus.
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus({ preventScroll: true });
  }, []);
  const line =
    task.op === "remove_passkey"
      ? isLastFactor(card, "passkey")
        ? flowCopy.removeLast
        : flowCopy.removeLine
      : task.op === "remove_app"
        ? isLastFactor(card, "app")
          ? flowCopy.removeLast
          : flowCopy.removeLine
        : task.op === "replace_recovery"
          ? flowCopy.replaceCodeLine
          : task.op === "remove_contact"
            ? flowCopy.removeContactLine
            : null;
  return (
    <>
      {line ? <p className={home.dialogText}>{line}</p> : null}
      <div className={styles.dialogActions}>
        <Button
          variant={task.op === "replace_recovery" ? "primary" : "quiet"}
          size="dialog"
          onClick={onConfirm}
        >
          {task.op === "replace_recovery" ? cardCopy.replace : flowCopy.removePrimary}
        </Button>
        <Button ref={cancel} variant="ghost" size="dialog" onClick={onCancel}>
          {flowCopy.cancel}
        </Button>
      </div>
    </>
  );
}

/** A base32 key in groups of four, as authenticator apps print it; copying takes it whole. */
function inGroups(secret: string): string {
  const plain = secret.replaceAll(" ", "");
  const groups: string[] = [];
  for (let at = 0; at < plain.length; at += 4) groups.push(plain.slice(at, at + 4));
  return groups.join(" ");
}

/** A factor check: the account's passkey, or the authenticator app's code (decision 12). */
function CheckStep({
  card,
  passkeysOffered,
  onChecked,
  onCancel,
  onSignedOut,
}: {
  card: SecurityCard;
  passkeysOffered: boolean;
  onChecked: () => void;
  onCancel: () => void;
  onSignedOut: () => void;
}) {
  const runs = useWebAuthnRuns();
  const [working, setWorking] = useState(false);
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "checking" | "refused" | "spent">("idle");
  const [line, setLine] = useState<string | null>(null);
  const lineId = useId();
  const passkey = card.passkeys.length > 0 && passkeysOffered && runs;
  const app = card.authenticatorApp?.state === "active";
  const passkeyButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  useFocusWhenFree(state === "spent", () => passkeyButton.current ?? cancelButton.current);

  function refused(error: unknown) {
    const code = refusalCode(error);
    if (code === "EXOMEM_SESSION_INVALID") return onSignedOut();
    if (code === "SESSION_CHECKS_SPENT") {
      setState("spent");
      return setLine(flowCopy.checksSpent);
    }
    if (code === "AUTHENTICATOR_LOCKED") {
      setState("spent");
      return setLine(cardCopy.appLocked);
    }
    setState("refused");
    setLine(
      error instanceof CeremonyError
        ? flowCopy.passkeyStopped
        : code === "PASSKEY_UNKNOWN"
          ? card.passkeys.length === 1
            ? flowCopy.passkeyUnknownLast
            : flowCopy.passkeyUnknown
          : code === "FACTOR_REFUSED"
            ? flowCopy.codeWrong
            : flowCopy.failed
    );
  }

  async function withPasskey() {
    if (working) return;
    setWorking(true);
    setLine(null);
    try {
      const options = await checkOptions();
      const response = await authenticate(options);
      // A passkey removed in another tab since the options were read: the provider hears of it.
      await sendAssertion(options, response, () => checkPasskey(response));
      onChecked();
    } catch (error) {
      if (!(error instanceof CeremonyError && error.failure === "aborted")) refused(error);
    } finally {
      setWorking(false);
    }
  }

  async function withApp(digits: string) {
    if (state === "checking" || state === "spent") return;
    setState("checking");
    setLine(flowCopy.checking);
    try {
      await checkApp(digits);
      onChecked();
    } catch (error) {
      setCode("");
      refused(error);
    }
  }

  return (
    <>
      <p className={home.dialogText}>{flowCopy.checkLine(passkey, app)}</p>
      {passkey ? (
        <div className={styles.dialogActions}>
          <Button
            ref={passkeyButton}
            data-step-focus
            variant="primary"
            size="dialog"
            working={working}
            onClick={() => void withPasskey()}
          >
            {working ? flowCopy.passkeyWorking : flowCopy.usePasskey}
          </Button>
        </div>
      ) : null}
      {app ? (
        <div className={styles.slots}>
          <CodeSlots
            label={flowCopy.appLabel}
            value={code}
            onChange={(digits) => {
              setCode(digits);
              if (state === "refused") setState("idle");
            }}
            onComplete={(digits) => void withApp(digits)}
            state={state}
            describedBy={lineId}
            name="authenticator-code"
          />
        </div>
      ) : null}
      <p
        id={lineId}
        className={
          state === "refused" || state === "spent"
            ? `${styles.status} ${styles.statusAlert}`
            : styles.status
        }
        role="status"
      >
        {line ?? (app ? flowCopy.appHint : "")}
      </p>
      {!passkey && !app ? (
        <p className={`${styles.status} ${styles.statusAlert}`}>{cardCopy.passkeysUnavailable}</p>
      ) : null}
      <div className={styles.dialogActions}>
        <Button ref={cancelButton} variant="ghost" size="dialog" onClick={onCancel}>
          {flowCopy.cancel}
        </Button>
      </div>
    </>
  );
}

/** Decision 8's emailed check code, for an account without a factor. */
function MailboxStep({
  email,
  onPassed,
  onCancel,
  onSignedOut,
}: {
  email: string | null;
  onPassed: () => void;
  onCancel: () => void;
  onSignedOut: () => void;
}) {
  const [sent, setSent] = useState<"sending" | "sent" | "failed">("sending");
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "checking" | "refused" | "spent">("idle");
  const [line, setLine] = useState<string | null>(null);
  const lineId = useId();
  const sending = useRef(false);
  const resendButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  // A spent check session offers nothing to send again to: Cancel is the next way on.
  useFocusWhenFree(state === "spent", () => cancelButton.current);
  // A failed send hides the code field; the focus lands on "Send a new code", not <body>.
  useFocusWhenFree(sent === "failed", () => resendButton.current);

  async function send() {
    if (sending.current) return;
    sending.current = true;
    setSent("sending");
    setLine(null);
    try {
      await sendEmailCheck();
      setSent("sent");
      setState("idle");
    } catch (error) {
      if (
        refusalCode(error) === "EXOMEM_SESSION_INVALID" ||
        refusalCode(error) === "RECOVERY_SESSION_INVALID"
      )
        return onSignedOut();
      setSent("failed");
      // The server's RATE_LIMITED message is a protocol string, not a line for the page.
      setLine(refusalCode(error) === "RATE_LIMITED" ? flowCopy.emailLimited : flowCopy.failed);
    } finally {
      sending.current = false;
    }
  }
  useEffect(() => {
    // Sends once when the step opens; "Send a new code" sends again.
    queueMicrotask(() => void send());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pass(digits: string) {
    if (state === "checking" || state === "spent") return;
    setState("checking");
    setLine(flowCopy.checking);
    try {
      await passEmailCheck(digits);
      onPassed();
    } catch (error) {
      setCode("");
      const refused = refusalCode(error);
      if (refused === "SESSION_CHECKS_SPENT") {
        setState("spent");
        setLine(flowCopy.checksSpent);
      } else {
        setState("refused");
        setLine(refused === "FACTOR_REFUSED" ? flowCopy.emailWrong : flowCopy.failed);
      }
    }
  }

  return (
    <>
      {sent !== "failed" ? (
        <p className={styles.status} role="status">
          {sent === "sending"
            ? flowCopy.emailSending
            : email
              ? flowCopy.emailSentTo(email)
              : flowCopy.emailSent}
        </p>
      ) : null}
      {sent !== "failed" ? (
        <div className={styles.slots}>
          <CodeSlots
            label={flowCopy.emailLabel}
            value={code}
            onChange={(digits) => {
              setCode(digits);
              if (state === "refused") setState("idle");
            }}
            onComplete={(digits) => void pass(digits)}
            state={sent === "sending" ? "checking" : state}
            describedBy={lineId}
            name="email-check-code"
          />
        </div>
      ) : null}
      {/* A live region: a refused code and a refused send are both read out. */}
      <p
        id={lineId}
        className={
          state === "refused" || state === "spent" || sent === "failed"
            ? `${styles.status} ${styles.statusAlert}`
            : styles.status
        }
        role="status"
      >
        {line ?? ""}
      </p>
      <div className={styles.dialogActions}>
        {state !== "spent" ? (
          <Button
            ref={resendButton}
            variant="secondary"
            size="dialog"
            working={sent === "sending"}
            onClick={() => void send()}
          >
            {flowCopy.emailResend}
          </Button>
        ) : null}
        <Button ref={cancelButton} variant="ghost" size="dialog" onClick={onCancel}>
          {flowCopy.cancel}
        </Button>
      </div>
    </>
  );
}

/** A recovery session proves its recovery or contact code before it enrols (decision 7). */
function CodeProofStep({
  card,
  tenantId,
  onProved,
  onCancel,
  onSignedOut,
}: {
  card: SecurityCard;
  tenantId: string | null;
  onProved: () => void;
  onCancel: () => void;
  onSignedOut: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (working) return;
    if (!tenantId) return setError(recoveryCopy.unavailable);
    setWorking(true);
    setError(null);
    try {
      // The page cannot tell which code key the typed code belongs to, so it signs one
      // challenge with each key's derivation and the server checks them in one call.
      const challenge = await recoverySessionChallenge();
      const signatures: CodeKeySignature[] = [];
      for (const key of card.codeKeys) {
        const signature = await signSessionChallenge(typed, tenantId, key.version, challenge);
        if (!signature) return setError(recoveryCopy.malformed);
        signatures.push({ codeKeyId: key.id, signature });
      }
      await proveCodeInRecovery({ challenge, signatures });
      onProved();
    } catch (refused) {
      const code = refusalCode(refused);
      if (code === "RECOVERY_SESSION_INVALID") return onSignedOut();
      setError(
        code === "FACTOR_REFUSED"
          ? recoveryCopy.wrong
          : code === "SESSION_CHECKS_SPENT"
            ? flowCopy.checksSpent
            : flowCopy.failed
      );
    } finally {
      setWorking(false);
    }
  }

  return (
    <form className={styles.dialogBody} onSubmit={(event) => void submit(event)} noValidate>
      <TextField
        label={recoveryHomeCopy.codeLabel}
        hint={recoveryCopy.hint}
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
        autoFocus
      />
      <div className={styles.dialogActions}>
        <Button type="submit" variant="primary" size="dialog" working={working}>
          {flowCopy.continue}
        </Button>
        <Button variant="ghost" size="dialog" onClick={onCancel}>
          {flowCopy.cancel}
        </Button>
      </div>
    </form>
  );
}

/** A new code, shown once, with copy and download; the next step asks for it back. */
function ShowCodeStep({
  code,
  kind,
  warn,
  onSaved,
  onCancel,
}: {
  code: string;
  kind: CodeKeyInput["kind"];
  warn: boolean;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([flowCopy.codeFileText(kind, code)], { type: "text/plain" })
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = flowCopy.codeFileName(kind);
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <>
      {warn && kind === "recovery" ? (
        <p className={home.dialogText}>{cardCopy.lossWarning}</p>
      ) : null}
      {/* A named group: a <p> cannot carry a name, and the group's is read before the code. */}
      <div className={styles.codeBox} role="group" aria-label={flowCopy.typeBackLabel(kind)}>
        <p className={styles.code}>{code}</p>
        <div className={styles.codeTools}>
          <Button
            size="row"
            onClick={() =>
              void navigator.clipboard.writeText(code).then(
                () => setCopied(true),
                () => setCopied(false)
              )
            }
            aria-live="polite"
          >
            {copied ? flowCopy.copied : flowCopy.copy}
          </Button>
          <Button size="row" onClick={download}>
            {flowCopy.download}
          </Button>
        </div>
      </div>
      <div className={styles.dialogActions}>
        <Button variant="primary" size="dialog" onClick={onSaved}>
          {flowCopy.saved}
        </Button>
        <Button variant="ghost" size="dialog" onClick={onCancel}>
          {flowCopy.cancel}
        </Button>
      </div>
    </>
  );
}

function TypeCodeStep({
  code,
  kind,
  derive,
  onConfirmed,
  onBack,
}: {
  code: string;
  kind: CodeKeyInput["kind"];
  derive: () => Promise<CodeKeyInput | null>;
  onConfirmed: (key: CodeKeyInput) => void;
  onBack: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!sameCode(typed, code)) return setError(flowCopy.typeBackWrong);
    setWorking(true);
    const key = await derive();
    setWorking(false);
    if (!key) return setError(flowCopy.failed);
    onConfirmed(key);
  }
  return (
    <form className={styles.dialogBody} onSubmit={(event) => void submit(event)} noValidate>
      <TextField
        label={flowCopy.typeBackLabel(kind)}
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
        autoFocus
      />
      <div className={styles.dialogActions}>
        <Button type="submit" variant="primary" size="dialog" working={working}>
          {flowCopy.continue}
        </Button>
        <Button variant="ghost" size="dialog" onClick={onBack}>
          {recoveryCopy.back}
        </Button>
      </div>
    </form>
  );
}

/** The authenticator app's QR code and typed key, then its first code (decision 5). */
function AppStep({
  enrolment,
  onConfirm,
  onRestart,
  sent,
  onCancel,
}: {
  enrolment: AppEnrolment;
  onConfirm: (code: string) => Promise<"done" | "wrong" | "expired">;
  sent: boolean;
  onRestart: () => void;
  onCancel: () => void;
}) {
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "checking" | "refused" | "spent">("idle");
  const [line, setLine] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const lineId = useId();
  const restartButton = useRef<HTMLButtonElement>(null);
  useFocusWhenFree(state === "spent", () => restartButton.current);
  async function confirm(digits: string) {
    if (state === "checking" || state === "spent") return;
    setState("checking");
    setLine(flowCopy.checking);
    const outcome = await onConfirm(digits);
    if (outcome === "done") return;
    setCode("");
    setState(outcome === "expired" ? "spent" : "refused");
    setLine(outcome === "expired" ? flowCopy.appExpired : flowCopy.codeWrong);
  }
  return (
    <>
      <p className={home.dialogText}>{flowCopy.appLine}</p>
      <div className={styles.qrWrap}>
        <QrCode value={enrolment.uri} label={flowCopy.qrLabel} />
      </div>
      <div>
        <span className={styles.secretLabel}>{flowCopy.secretLabel}</span>
        <div className={styles.secretRow}>
          <span className={styles.secret}>{inGroups(enrolment.secretText)}</span>
          <Button
            size="row"
            onClick={() =>
              void navigator.clipboard.writeText(enrolment.secretText.replaceAll(" ", "")).then(
                () => setCopied(true),
                () => setCopied(false)
              )
            }
            aria-live="polite"
          >
            {copied ? flowCopy.copied : flowCopy.copy}
          </Button>
        </div>
      </div>
      <div className={styles.slots}>
        <CodeSlots
          label={flowCopy.appConfirmLabel}
          value={code}
          onChange={(digits) => {
            setCode(digits);
            if (state === "refused") setState("idle");
          }}
          onComplete={(digits) => void confirm(digits)}
          state={state}
          describedBy={lineId}
          name="authenticator-code"
        />
        <p
          id={lineId}
          className={
            state === "refused" || state === "spent"
              ? `${styles.status} ${styles.statusAlert}`
              : styles.status
          }
          role="status"
        >
          {line ?? flowCopy.appConfirmLabel}
        </p>
      </div>
      <div className={styles.dialogActions}>
        {state === "spent" ? (
          <Button ref={restartButton} variant="primary" size="dialog" onClick={onRestart}>
            {flowCopy.tryAgain}
          </Button>
        ) : null}
        <Button variant="ghost" size="dialog" disabled={sent} onClick={onCancel}>
          {flowCopy.cancel}
        </Button>
      </div>
    </>
  );
}

/** Names a passkey just added (from the card's default), or renames one. */
function NameStep({
  initial,
  passkeyId,
  fresh,
  onChanged,
  onDone,
  onSignedOut,
}: {
  initial: string;
  passkeyId: string;
  /** Just added: the name field starts from the card's default name. */
  fresh: boolean;
  onChanged: () => Promise<SecurityCard | null>;
  onDone: () => void;
  onSignedOut: () => void;
}) {
  const [name, setName] = useState(initial);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(!fresh);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    // The server names a new passkey by its kind; the card that the save refreshed holds it.
    void onChanged().then((card) => {
      const saved = card?.passkeys.find((passkey) => passkey.id === passkeyId);
      if (saved) setName((current) => current || saved.name);
    });
  }, [fresh, onChanged, passkeyId]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return setError(`Enter a ${flowCopy.nameLabel.toLowerCase()}.`);
    setWorking(true);
    try {
      await renamePasskey(passkeyId, trimmed);
      await onChanged();
      onDone();
    } catch (refused) {
      if (refusalCode(refused) === "EXOMEM_SESSION_INVALID") return onSignedOut();
      setError(flowCopy.failed);
    } finally {
      setWorking(false);
    }
  }
  return (
    <form className={styles.dialogBody} onSubmit={(event) => void submit(event)} noValidate>
      <TextField
        label={flowCopy.nameLabel}
        maxLength={64}
        value={name}
        error={error ?? undefined}
        onChange={(event) => {
          setName(event.target.value);
          setError(null);
        }}
        autoFocus
      />
      <div className={styles.dialogActions}>
        <Button type="submit" variant="primary" size="dialog" working={working}>
          {flowCopy.saveName}
        </Button>
        <Button variant="ghost" size="dialog" onClick={onDone}>
          {fresh ? flowCopy.done : flowCopy.cancel}
        </Button>
      </div>
    </form>
  );
}

/**
 * A proof on its own, for a change that is not a factor change: Home's email change asks for a
 * factor check on an account with a factor, and for a fresh emailed check code on one without
 * (decisions 8 and 12). The caller sends its change again once the proof passed.
 */
export function ProofDialog({
  need,
  email,
  onProved,
  onClose,
  onSignedOut,
}: {
  need: "factor_check" | "mailbox";
  email: string | null;
  onProved: () => void;
  onClose: () => void;
  onSignedOut: () => void;
}) {
  const gate = useLockGate(onClose);
  function proved() {
    if (gate.active()) onProved();
  }
  const [card, setCard] = useState<
    { card: SecurityCard; passkeysOffered: boolean } | "failed" | null
  >(null);
  useEffect(() => {
    if (need !== "factor_check") return;
    void readFactors().then(
      (factors) => setCard({ card: factors.card, passkeysOffered: factors.passkeysOffered }),
      (error) =>
        refusalCode(error) === "EXOMEM_SESSION_INVALID" ? onSignedOut() : setCard("failed")
    );
  }, [need, onSignedOut]);
  // The dialog opens on "Checking…", so the check's controls arrive after the focus has landed.
  const body = useRef<HTMLDivElement>(null);
  const loaded = card !== null;
  useLayoutEffect(() => {
    if (loaded) focusStep(body.current);
  }, [loaded]);
  return (
    <Modal
      open
      onClose={gate.close}
      title={need === "factor_check" ? flowCopy.checkTitle : flowCopy.emailTitle}
      placement="side"
    >
      <div ref={body} className={styles.dialogBody}>
        {need === "mailbox" ? (
          <MailboxStep
            email={email}
            onPassed={proved}
            onCancel={gate.close}
            onSignedOut={onSignedOut}
          />
        ) : card === "failed" ? (
          <>
            <p className={`${styles.status} ${styles.statusAlert}`} role="alert">
              {flowCopy.failed}
            </p>
            <div className={styles.dialogActions}>
              <Button variant="ghost" size="dialog" onClick={gate.close}>
                {flowCopy.cancel}
              </Button>
            </div>
          </>
        ) : card ? (
          <CheckStep
            card={card.card}
            passkeysOffered={card.passkeysOffered}
            onChecked={proved}
            onCancel={gate.close}
            onSignedOut={onSignedOut}
          />
        ) : (
          <p className={styles.status} role="status">
            {flowCopy.checking}
          </p>
        )}
      </div>
    </Modal>
  );
}
