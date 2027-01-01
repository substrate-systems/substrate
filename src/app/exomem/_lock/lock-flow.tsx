"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import { TextField } from "@/components/exomem/TextField";
import type { AuthenticationResponseJSON } from "@simplewebauthn/browser";
import type {
  CeremonyArguments,
  CeremonyProof,
  CodeKeyInput,
} from "@/lib/exomem-hosted/ceremony-proof";
import { HostedBrowserError } from "@/lib/exomem-hosted/hosted-browser";
import type { PasskeyView } from "@/lib/exomem-hosted/passkeys";
import { Section } from "../home/home-chrome";
import { TenantLockNoticeRows } from "../home/home-lock-notices";
import type { LockNotice } from "../home/home-api";
import { dayMonthTime, shortDateTime } from "../home/home-format";
import { passEmailCheck, readFactors, refusalCode, sendEmailCheck } from "../_factors/factor-api";
import { ProofDialog } from "../_factors/factor-flow";
import { focusAfterRender } from "../_factors/focus";
import {
  serverSeconds,
  signCeremonyProof,
  signChosenCeremonyProof,
  type LockCeremonyOperation,
} from "./ceremony";
import {
  codeFileName,
  codeFileText,
  codeFromFile,
  mintCodeWrap,
  openCodeWrap,
  savedCodeMatches,
} from "./codes";
import { lockCopy, refusalCopy } from "./copy";
import {
  base64url,
  ceremonyPublicKey,
  ceremonySeed,
  escrowRecipient,
  keyCheckValue,
  newRoot,
} from "./lock-format";
import {
  cancelLockWait,
  HOME_WAIT_OPERATIONS,
  enableTenantLock,
  enrolLockWrap,
  issueLockChallenge,
  issuePasswordUnlockChallenge,
  passkeyEnrolmentCandidates,
  readLockStatus,
  registerLockCeremonyKey,
  removeLockWrap,
  startLockWait,
  unlockCodeWrap,
  unlockWithPasswordCheck,
  type HomeWaitOperation,
  type LockAppCodes,
  type LockStatus,
  type PasskeyEnrolmentCandidate,
  type TenantLockWait,
} from "./lock-api";
import { enrolPasskeyWrap, unlockPasskeyWrap } from "./passkey-prf";
import { enrolPassword, passwordStrength, preparePasswordUnlock } from "./password";
import { lostReply, mayBeSaved } from "./lock-request";
import { useLockGate } from "./use-lock-gate";
import { useHeldRoot } from "./held-root";
import styles from "./lock.module.css";

// `stale`: a later read failed, so the status shown is the last one known, marked as such.
type Read =
  | { state: "loading" }
  | { state: "off" }
  | { state: "failed" }
  | { state: "ready"; status: LockStatus; stale: boolean };

type SetupStep =
  | "restart"
  | "warning"
  | "recovery"
  | "confirm"
  | "contact"
  | "method"
  | "password"
  | "passkey"
  | "email"
  | "done";

type MintedRecovery = {
  code: string;
  wrap: string;
  codeKey: CodeKeyInput;
  keyCheckValue: string;
};

type Setup = {
  root: Uint8Array;
  version: number;
  seed: Uint8Array;
  recovery: MintedRecovery;
  codeKeys: CodeKeyInput[];
};

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function errorCode(error: unknown): string | null {
  return error instanceof HostedBrowserError ? error.code : refusalCode(error);
}

export function errorText(error: unknown, fallback = lockCopy.failed): string {
  if (lostReply(error)) return lockCopy.lostReply;
  const mapped = refusalCopy(errorCode(error));
  if (mapped) return mapped;
  if (errorCode(error) === "TENANT_LOCK_PASSWORD_PAUSED") return lockCopy.unlockPaused(null);
  if (errorCode(error) === "PASSKEY_DENIED" && error instanceof Error) return error.message;
  return fallback;
}

type LockGate = ReturnType<typeof useLockGate>;

function holdsCode(status: LockStatus, code: CodeKeyInput) {
  return status.activeCodeKeys.some(
    (key) =>
      key.kind === code.kind && key.version === code.version && key.publicKey === code.publicKey
  );
}

async function proofFor<O extends LockCeremonyOperation>(input: {
  cellId: string;
  operation: O;
  arguments: CeremonyArguments[O];
  seed: Uint8Array;
  clock: Pick<LockStatus, "serverNow" | "readAt">;
  signal?: AbortSignal;
}): Promise<CeremonyProof> {
  const issued = await issueLockChallenge({
    cellId: input.cellId,
    operation: input.operation,
    arguments: input.arguments,
  });
  input.signal?.throwIfAborted();
  return signCeremonyProof({
    operation: input.operation,
    arguments: input.arguments,
    cellId: input.cellId,
    sessionId: issued.sessionId,
    challenge: issued.challenge,
    ceremonySeed: input.seed,
    now: serverSeconds(input.clock),
  });
}

async function submitWrap(
  input: {
    cellId: string;
    seed: Uint8Array;
    arguments: CeremonyArguments["enrolLockWrap"];
    savedCodeConfirmed?: boolean;
    response?: AuthenticationResponseJSON | null;
    clock: Pick<LockStatus, "serverNow" | "readAt">;
    gate?: LockGate;
  } & LockAppCodes
): Promise<void> {
  const { gate } = input;
  const signal = gate?.signal();
  const proof = await proofFor({
    cellId: input.cellId,
    operation: "enrolLockWrap",
    arguments: input.arguments,
    seed: input.seed,
    clock: input.clock,
    signal,
  });
  signal?.throwIfAborted();
  const send = () =>
    enrolLockWrap({
      cellId: input.cellId,
      arguments: input.arguments,
      savedCodeConfirmed: input.savedCodeConfirmed === true,
      response: input.response ?? null,
      proof,
      totpCode: input.totpCode,
      nextTotpCode: input.nextTotpCode,
    });
  if (gate) await gate.send(send);
  else await send();
}

function passkeyCandidate(
  passkey: PasskeyView,
  candidates: PasskeyEnrolmentCandidate[]
): PasskeyEnrolmentCandidate {
  return (
    candidates.find((candidate) => candidate.credentialId === passkey.credentialId) ?? {
      credentialId: passkey.credentialId,
      verdict: "untested",
    }
  );
}

function passkeyChoiceDetail(
  passkey: PasskeyView,
  candidates: PasskeyEnrolmentCandidate[]
): string {
  const candidate = passkeyCandidate(passkey, candidates);
  if (candidate.verdict === "denied") return candidate.reason ?? lockCopy.passkeyFailed;
  if (candidate.verdict === "untested") return lockCopy.passkeyUntested;
  return lockCopy.passkeyMethod;
}

function downloadText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function copyText(text: string, setCopied: (value: boolean) => void) {
  void navigator.clipboard?.writeText(text).then(() => {
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  });
}

export function StatusMessage({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className={`${styles.status} ${styles.statusAlert}`} role="alert">
      {message}
    </p>
  );
}

/**
 * The authenticator-app codes one dialog sends. A locked app needs the code it shows now and the
 * next one: the status says so, and so does a refusal when a miss locks the app mid-dialog. Any
 * pass leaves the app unlocked, so the dialog asks for one code again before the status is reread.
 */
export function useAppCodes(status: LockStatus) {
  const [code, setCode] = useState("");
  const [nextCode, setNextCode] = useState("");
  // null follows the status; true or false is what this dialog's last answer showed.
  const [locked, setLocked] = useState<boolean | null>(null);
  const pair = status.totpRequired && (locked ?? status.totpLocked);
  return {
    code,
    nextCode,
    pair,
    setCode,
    setNextCode,
    sent(): LockAppCodes {
      if (!status.totpRequired) return { totpCode: null };
      return pair ? { totpCode: code, nextTotpCode: nextCode } : { totpCode: code };
    },
    passed() {
      setCode("");
      setNextCode("");
      setLocked(false);
    },
    refused(refusal: string | null) {
      if (refusal === "AUTHENTICATOR_PAIR_REQUIRED") setLocked(true);
    },
  };
}

type AppCodes = ReturnType<typeof useAppCodes>;

export function TotpGate({
  status,
  codes,
  required = false,
}: {
  status: LockStatus;
  codes: AppCodes;
  required?: boolean;
}) {
  if (!status.totpRequired) return null;
  const current = (
    <TextField
      label={lockCopy.totpLabel}
      hint={codes.pair ? lockCopy.totpPairHint : lockCopy.totpHint}
      value={codes.code}
      onChange={(event) => codes.setCode(event.currentTarget.value)}
      inputMode="numeric"
      autoComplete="one-time-code"
      required={required}
    />
  );
  if (!codes.pair) return current;
  return (
    <>
      {current}
      <TextField
        label={lockCopy.totpNextLabel}
        hint={lockCopy.totpNextHint}
        value={codes.nextCode}
        onChange={(event) => codes.setNextCode(event.currentTarget.value)}
        inputMode="numeric"
        autoComplete="off"
        required={required}
      />
    </>
  );
}

export function SetupDialog({
  status,
  email,
  onDone,
  onClose,
}: {
  status: LockStatus;
  email: string | null;
  /** Reads the lock again; resolves with its status, or null when the read failed. */
  onDone: () => Promise<LockStatus | null>;
  onClose: () => void;
}) {
  const gate = useLockGate(onClose);
  const interrupted = status.ceremonyKeyRegistered && !status.enabled && status.wraps.length > 0;
  const [step, setStep] = useState<SetupStep>(interrupted ? "restart" : "warning");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [typedCode, setTypedCode] = useState("");
  const [password, setPassword] = useState("");
  const [passwordAgain, setPasswordAgain] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const passedEmailCode = useRef<string | null>(null);
  const appCodes = useAppCodes(status);
  const [passkeys, setPasskeys] = useState<PasskeyView[] | null>(null);
  const [passkeyCandidates, setPasskeyCandidates] = useState<PasskeyEnrolmentCandidate[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const emailRequested = useRef(false);

  const version = status.rootKeyVersion ?? 1;
  const floorExponent = Math.log10(status.passwordFloorGuesses);
  const floorText = Number.isInteger(floorExponent)
    ? `10^${floorExponent}`
    : status.passwordFloorGuesses.toLocaleString("en-GB");

  function sendEmail() {
    emailRequested.current = true;
    void sendEmailCheck().catch(() => {
      setMessage(lockCopy.emailSendFailed);
      emailRequested.current = false;
    });
  }

  function goToEmail() {
    setStep("email");
    if (!emailRequested.current) sendEmail();
  }

  async function run(
    action: string,
    work: () => Promise<void>,
    messageFor?: (error: unknown) => string | null
  ) {
    if (busy) return;
    setBusy(action);
    setMessage(null);
    try {
      await work();
    } catch (error) {
      appCodes.refused(errorCode(error));
      setMessage(messageFor?.(error) ?? errorText(error));
    } finally {
      setBusy(null);
    }
  }

  async function register() {
    await run(lockCopy.acknowledging, async () => {
      const root = newRoot();
      const seed = ceremonySeed(root, status.cellId, version);
      const publicKey = hex(await ceremonyPublicKey(root, status.cellId, version));
      const keyCheck = hex(keyCheckValue(root, status.cellId, version));
      const args = { publicKey, keyCheckValue: keyCheck, rootKeyVersion: version };
      const proof = await proofFor({
        cellId: status.cellId,
        operation: "registerCeremonyKey",
        arguments: args,
        seed,
        clock: status,
      });
      await registerLockCeremonyKey({
        cellId: status.cellId,
        ...args,
        warningAcknowledged: true,
        proof,
      });
      const minted = await mintCodeWrap({
        kind: "recovery",
        root,
        cellId: status.cellId,
        rootKeyVersion: version,
        tenantId: status.tenantId,
        codeKeyVersion: status.nextCodeKeyVersion,
      });
      setSetup({
        root,
        version,
        seed,
        recovery: {
          ...minted,
          keyCheckValue: base64url(keyCheckValue(root, status.cellId, version)),
        },
        codeKeys: [
          ...status.activeCodeKeys.filter((key) => key.kind === "contact"),
          minted.codeKey,
        ],
      });
      setStep("recovery");
    });
  }

  async function confirmRecovery(event: FormEvent) {
    event.preventDefault();
    if (!setup) return;
    const current = setup;
    await run(lockCopy.confirming, async () => {
      const matches = await savedCodeMatches({
        kind: "recovery",
        typed: typedCode,
        wrap: current.recovery.wrap,
        keyCheckValue: current.recovery.keyCheckValue,
        cellId: status.cellId,
        rootKeyVersion: current.version,
        tenantId: status.tenantId,
        codeKey: current.recovery.codeKey,
      });
      if (!matches) {
        setMessage(lockCopy.confirmWrong);
        return;
      }
      const args: CeremonyArguments["enrolLockWrap"] = {
        method: "recovery_code",
        wrap: current.recovery.wrap,
        credentialId: null,
        prfSalt: null,
        password: null,
        codeKey: current.recovery.codeKey,
      };
      await submitWrap({
        cellId: status.cellId,
        clock: status,
        seed: current.seed,
        arguments: args,
        savedCodeConfirmed: true,
        ...appCodes.sent(),
      });
      appCodes.passed();
      setStep(status.activeCodeKeys.some((key) => key.kind === "contact") ? "contact" : "method");
    });
  }

  async function submitPassword(event: FormEvent) {
    event.preventDefault();
    if (!setup) return;
    const current = setup;
    if (password !== passwordAgain) {
      setMessage(lockCopy.passwordMismatch);
      return;
    }
    const strength = passwordStrength(password, status.passwordFloorGuesses, email ? [email] : []);
    if (!strength.acceptable) {
      setMessage(lockCopy.passwordWeak);
      return;
    }
    await run(lockCopy.passwordSetting, async () => {
      const enrolled = await enrolPassword({
        password,
        root: current.root,
        cellId: status.cellId,
        version: current.version,
      });
      const args: CeremonyArguments["enrolLockWrap"] = {
        method: "password",
        wrap: enrolled.wrap,
        credentialId: null,
        prfSalt: null,
        password: {
          salt: enrolled.salt,
          memoryKiB: enrolled.memoryKiB,
          iterations: enrolled.iterations,
          parallelism: enrolled.parallelism,
          checkPublicKey: enrolled.checkPublicKey,
        },
        codeKey: null,
      };
      await submitWrap({
        cellId: status.cellId,
        clock: status,
        seed: current.seed,
        arguments: args,
        ...appCodes.sent(),
      });
      appCodes.passed();
      setPassword("");
      setPasswordAgain("");
      goToEmail();
    });
  }

  async function choosePasskeys() {
    await run(lockCopy.working, async () => {
      const [factors, candidates] = await Promise.all([
        readFactors(),
        passkeyEnrolmentCandidates({ cellId: status.cellId }),
      ]);
      const usable = factors.card.passkeys.filter((passkey) => passkey.status.state === "active");
      setPasskeys(usable);
      setPasskeyCandidates(candidates);
      setStep("passkey");
    });
  }

  async function enrolPasskey(passkey: PasskeyView) {
    if (!setup) return;
    const current = setup;
    await run(lockCopy.passkeyWorking, async () => {
      const enrolled = await enrolPasskeyWrap({
        credentialId: passkey.credentialId,
        root: current.root,
        cellId: status.cellId,
        version: current.version,
      });
      if (!enrolled.ok) {
        setMessage(lockCopy.passkeyFailed);
        return;
      }
      const args: CeremonyArguments["enrolLockWrap"] = {
        method: "prf_passkey",
        wrap: enrolled.value.wrap,
        credentialId: enrolled.value.credentialId,
        prfSalt: enrolled.value.prfSalt,
        password: null,
        codeKey: null,
      };
      await submitWrap({
        cellId: status.cellId,
        clock: status,
        seed: current.seed,
        arguments: args,
        response: enrolled.value.response,
        ...appCodes.sent(),
      });
      appCodes.passed();
      goToEmail();
    });
  }

  async function enable(event: FormEvent) {
    event.preventDefault();
    if (!setup) return;
    const current = setup;
    await run(
      lockCopy.emailChecking,
      async () => {
        const signal = gate.signal();
        // The server takes a passed code only once, so a retry does not send it again.
        if (passedEmailCode.current !== emailCode) {
          await passEmailCheck(emailCode);
          passedEmailCode.current = emailCode;
        }
        signal.throwIfAborted();
        const args = {
          recipient: await escrowRecipient(current.root, status.cellId, current.version),
          codeKeys: current.codeKeys,
        };
        signal.throwIfAborted();
        const proof = await proofFor({
          cellId: status.cellId,
          operation: "firstTenantLockedStatement",
          arguments: args,
          seed: current.seed,
          clock: status,
          signal,
        });
        signal.throwIfAborted();
        try {
          await gate.send(() =>
            enableTenantLock({
              cellId: status.cellId,
              ...args,
              proof,
              ...appCodes.sent(),
            })
          );
          if (signal.aborted) return;
          await onDone();
        } catch (error) {
          // The lock can be on although no answer says so.
          const lost = lostReply(error);
          if (lost) setMessage(lockCopy.lostReply);
          const fresh = await onDone();
          if (signal.aborted) return;
          // A read of another cell says nothing about this one.
          if (fresh?.cellId !== status.cellId) {
            if (lost) return;
            throw error;
          }
          if (!fresh.enabled) {
            if (lost) return setMessage(lockCopy.lockNotOnYet);
            throw error;
          }
          // Only this window's own recovery code proves that its codes open the vault.
          const { publicKey } = current.recovery.codeKey;
          if (!fresh.activeCodeKeys.some((key) => key.publicKey === publicKey))
            return setMessage(lockCopy.lockFromElsewhere);
        }
        setStep("done");
      },
      (error) =>
        errorCode(error) === "FACTOR_REFUSED"
          ? lockCopy.emailWrong
          : ["CEREMONY_EXPIRED", "EMAIL_CHECK_REQUIRED"].includes(errorCode(error) ?? "")
            ? lockCopy.emailCodeSpent
            : null
    );
  }

  const title =
    step === "restart"
      ? lockCopy.warningTitle
      : step === "warning"
        ? lockCopy.warningTitle
        : step === "recovery"
          ? lockCopy.recoveryTitle
          : step === "confirm"
            ? lockCopy.confirmTitle
            : step === "contact"
              ? lockCopy.contactSetupTitle
              : step === "method"
                ? lockCopy.methodTitle
                : step === "password"
                  ? lockCopy.passwordTitle
                  : step === "passkey"
                    ? lockCopy.passkeyChooseTitle
                    : step === "email"
                      ? lockCopy.emailTitle
                      : lockCopy.enabledTitle;

  return (
    <Modal
      open
      title={title}
      onClose={gate.close}
      placement="side"
      // From the first code to the end: a lost setup would leave its saved codes without a lock.
      holds={step !== "restart" && step !== "warning" && step !== "done"}
    >
      <div className={styles.dialogBody}>
        {step === "restart" ? (
          <>
            <p className={styles.noticeText}>{lockCopy.interruptedSetup}</p>
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" onClick={() => setStep("warning")}>
                {lockCopy.startFreshSetup}
              </Button>
              <Button variant="ghost" size="dialog" onClick={onClose}>
                {lockCopy.cancel}
              </Button>
            </div>
          </>
        ) : null}

        {step === "warning" ? (
          <>
            <p className={styles.noticeText}>{lockCopy.warningBody}</p>
            <p className={styles.detailText}>{lockCopy.onlySignInFactorLoss}</p>
            <p className={styles.detailText}>{lockCopy.warningSession}</p>
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button
                variant="primary"
                size="dialog"
                working={busy !== null}
                onClick={() => void register()}
              >
                {busy ? lockCopy.acknowledging : lockCopy.acknowledge}
              </Button>
              <Button variant="ghost" size="dialog" onClick={onClose}>
                {lockCopy.cancel}
              </Button>
            </div>
          </>
        ) : null}

        {step === "recovery" && setup ? (
          <>
            <p className={styles.detailText}>{lockCopy.recoveryBody}</p>
            <div className={styles.codeBox}>
              <p className={styles.code}>{setup.recovery.code}</p>
              <div className={styles.codeTools}>
                <Button size="row" onClick={() => copyText(setup.recovery.code, setCopied)}>
                  {copied ? lockCopy.copied : lockCopy.copy}
                </Button>
                <Button
                  size="row"
                  onClick={() =>
                    downloadText(
                      codeFileName("recovery"),
                      codeFileText({
                        kind: "recovery",
                        email: email ?? "",
                        code: setup.recovery.code,
                        created: new Date(),
                      })
                    )
                  }
                >
                  {lockCopy.download}
                </Button>
              </div>
            </div>
            <p className={styles.detailText}>{lockCopy.printableTitle}</p>
            <pre className={styles.printable}>
              {codeFileText({
                kind: "recovery",
                email: email ?? "",
                code: setup.recovery.code,
                created: new Date(),
              })}
            </pre>
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" onClick={() => setStep("confirm")}>
                {lockCopy.saved}
              </Button>
            </div>
          </>
        ) : null}

        {step === "confirm" ? (
          <form className={styles.dialogBody} onSubmit={(event) => void confirmRecovery(event)}>
            <p className={styles.detailText}>{lockCopy.confirmBody}</p>
            <TextField
              label={lockCopy.codeLabel}
              value={typedCode}
              onChange={(event) => setTypedCode(event.currentTarget.value)}
              autoComplete="off"
              code
              required
            />
            <label className={styles.fileInput}>
              {lockCopy.uploadLabel}
              <input
                type="file"
                accept=".txt,text/plain"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (!file) return;
                  void file.text().then((text) => {
                    const code = codeFromFile(text);
                    if (code) setTypedCode(code);
                    else setMessage(lockCopy.codeFileUnreadable);
                  });
                }}
              />
            </label>
            <TotpGate status={status} codes={appCodes} required />
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" type="submit" working={busy !== null}>
                {busy ? lockCopy.confirming : lockCopy.confirm}
              </Button>
              <Button variant="ghost" size="dialog" onClick={() => setStep("recovery")}>
                {lockCopy.back}
              </Button>
            </div>
          </form>
        ) : null}

        {step === "contact" && setup ? (
          <ManageCode
            gate={gate}
            kind="contact"
            status={{ ...status, nextCodeKeyVersion: status.nextCodeKeyVersion + 1 }}
            root={setup.root}
            version={setup.version}
            email={email}
            onDone={async (codeKey) => {
              setSetup({
                ...setup,
                codeKeys: [...setup.codeKeys.filter((key) => key.kind !== "contact"), codeKey],
              });
              setStep("method");
            }}
          />
        ) : null}

        {step === "method" ? (
          <>
            <p className={styles.detailText}>{lockCopy.guessingDisclosure(floorText)}</p>
            <div className={styles.methodList}>
              <button type="button" className={styles.choice} onClick={() => void choosePasskeys()}>
                <span className={styles.choiceName}>{lockCopy.passkeyMethod}</span>
                <span className={styles.choiceDetail}>{lockCopy.passkeyDetail}</span>
              </button>
              <button type="button" className={styles.choice} onClick={() => setStep("password")}>
                <span className={styles.choiceName}>{lockCopy.passwordMethod}</span>
                <span className={styles.choiceDetail}>{lockCopy.passwordDetail}</span>
              </button>
            </div>
            <StatusMessage message={message} />
          </>
        ) : null}

        {step === "password" ? (
          <form className={styles.dialogBody} onSubmit={(event) => void submitPassword(event)}>
            <TextField
              label={lockCopy.passwordLabel}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
              autoComplete="new-password"
              required
            />
            <TextField
              label={lockCopy.passwordAgainLabel}
              type="password"
              value={passwordAgain}
              onChange={(event) => setPasswordAgain(event.currentTarget.value)}
              autoComplete="new-password"
              required
            />
            <TotpGate status={status} codes={appCodes} required />
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" type="submit" working={busy !== null}>
                {busy ? lockCopy.passwordSetting : lockCopy.passwordSet}
              </Button>
              <Button variant="ghost" size="dialog" onClick={() => setStep("method")}>
                {lockCopy.back}
              </Button>
            </div>
          </form>
        ) : null}

        {step === "passkey" ? (
          <>
            {passkeys && passkeys.length > 0 ? (
              <div className={styles.methodList}>
                {passkeys.map((passkey) => (
                  <button
                    type="button"
                    key={passkey.id}
                    className={styles.choice}
                    disabled={passkeyCandidate(passkey, passkeyCandidates).verdict === "denied"}
                    onClick={() => void enrolPasskey(passkey)}
                  >
                    <span className={styles.choiceName}>{passkey.name}</span>
                    <span className={styles.choiceDetail}>
                      {passkeyChoiceDetail(passkey, passkeyCandidates)}
                    </span>
                  </button>
                ))}
              </div>
            ) : passkeys === null ? (
              <p className={styles.detailText}>{lockCopy.working}</p>
            ) : (
              <p className={styles.detailText}>{lockCopy.noPasskeys}</p>
            )}
            <TotpGate status={status} codes={appCodes} />
            <StatusMessage message={message ?? (busy ? lockCopy.passkeyWorking : null)} />
            <div className={styles.dialogActions}>
              <Button variant="ghost" size="dialog" onClick={() => setStep("method")}>
                {lockCopy.back}
              </Button>
            </div>
          </>
        ) : null}

        {step === "email" ? (
          <form className={styles.dialogBody} onSubmit={(event) => void enable(event)}>
            <p className={styles.detailText}>{lockCopy.emailBody(email)}</p>
            <TextField
              label={lockCopy.emailLabel}
              value={emailCode}
              onChange={(event) => setEmailCode(event.currentTarget.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              required
            />
            <TotpGate status={status} codes={appCodes} required />
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" type="submit" working={busy !== null}>
                {busy ? lockCopy.emailChecking : lockCopy.emailCheck}
              </Button>
              <Button
                variant="ghost"
                size="dialog"
                disabled={busy !== null}
                onClick={() => {
                  setMessage(null);
                  sendEmail();
                }}
              >
                {lockCopy.resend}
              </Button>
              <Button variant="ghost" size="dialog" onClick={gate.close} disabled={gate.sent}>
                {lockCopy.cancel}
              </Button>
            </div>
          </form>
        ) : null}

        {step === "done" ? (
          <>
            <p className={styles.noticeText}>{lockCopy.enabledBody}</p>
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" onClick={onClose}>
                {lockCopy.done}
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </Modal>
  );
}

/**
 * Cancels the tenant's live request with an unlocked root, over a challenge the browser picks.
 * The server answers whether a request was still live: one used or expired since the last read
 * was not cancelled, whatever the screen showed.
 */
async function cancelWaitWithRoot(
  status: LockStatus,
  root: Uint8Array,
  version: number,
  send: (input: {
    proof: CeremonyProof;
  }) => Promise<{ cancelled: boolean } | undefined> = cancelLockWait
): Promise<WaitCancel> {
  const proof = await signChosenCeremonyProof({
    operation: "cancelLockWait",
    arguments: {},
    cellId: status.cellId,
    sessionId: status.sessionId,
    clock: status,
    ceremonySeed: ceremonySeed(root, status.cellId, version),
  });
  const result = await send({ proof });
  if (!result) return "failed";
  return result.cancelled ? "cancelled" : "nothingLive";
}

/**
 * What an unlock did to the live request: none was shown, it was cancelled, the server found none
 * still live (it ran or ended first), the cancel failed or its reply went missing.
 */
export type WaitCancel = "none" | "cancelled" | "nothingLive" | "failed" | "unknown";

/**
 * The unlock choices. `onLost` adds the path for an owner without any secret; `children` adds a
 * caller's own choice, such as using a request that has finished waiting.
 */
export function UnlockDialog({
  status,
  onUnlocked,
  onClose,
  title = lockCopy.unlockTitle,
  holds,
  onLost,
  refreshWait = readLockStatus,
  onWaitRead,
  children,
}: {
  status: LockStatus;
  onUnlocked: (root: Uint8Array, version: number, waitCancel: WaitCancel) => void;
  onClose: (waitCancel?: WaitCancel) => void;
  title?: string;
  /** See `holds` of Modal. */
  holds?: boolean;
  onLost?: () => void;
  refreshWait?: () => Promise<LockStatus | null>;
  onWaitRead?: (current: LockStatus) => void;
  children?: (unlocking: boolean) => ReactNode;
}) {
  const [method, setMethod] = useState<"password" | "recovery_code" | "contact_code" | null>(null);
  const [secret, setSecret] = useState("");
  const appCodes = useAppCodes(status);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const hasPasskey = status.wraps.some(
    (wrap) => wrap.method === "prf_passkey" && !wrap.passkeyRevoked
  );
  const hasPassword = status.wraps.some((wrap) => wrap.method === "password");
  const hasContact = status.wraps.some((wrap) => wrap.method === "contact_code");

  const gate = useLockGate(onClose);
  const closeAfterWait = useRef(false);

  function close() {
    // A wait cancellation already sent must finish, but the next action can still be stopped.
    if (!gate.close()) closeAfterWait.current = true;
  }

  function choose(next: typeof method) {
    if (!gate.restart()) return;
    setBusy(false);
    setSecret("");
    setMessage(null);
    setMethod(next);
  }

  async function run(
    work: (signal: AbortSignal) => Promise<{ root: Uint8Array; version: number } | null>
  ) {
    if (busy) return;
    const signal = gate.signal();
    setBusy(true);
    setMessage(null);
    try {
      const key = await work(signal);
      if (signal.aborted) return;
      if (!key) {
        setMessage(lockCopy.unlockWrong);
        return;
      }
      // Unlock routes only serve a wrap. Home promises to cancel a live request on unlock.
      let outcome: WaitCancel = "none";
      if (status.wait) {
        try {
          outcome = await cancelWaitWithRoot(status, key.root, key.version, (input) => {
            signal.throwIfAborted();
            return gate.send(() => cancelLockWait(input));
          });
        } catch (error) {
          if (signal.aborted) return;
          if (lostReply(error)) {
            // The wait may have ended. Never continue into a second change on a missing reply.
            void refreshWait().then(
              (current) => {
                if (
                  !signal.aborted &&
                  current?.cellId === status.cellId &&
                  current.sessionId === status.sessionId
                ) {
                  onWaitRead?.(current);
                  // Leave the message alone when another try has replaced it.
                  if (current.wait)
                    setMessage((shown) =>
                      shown === lockCopy.lostReply ? lockCopy.cancelFailed : shown
                    );
                }
              },
              () => {}
            );
            if (closeAfterWait.current) onClose("unknown");
            else setMessage(lockCopy.lostReply);
            return;
          }
          outcome = "failed";
        }
      }
      if (signal.aborted) return;
      if (closeAfterWait.current) onClose(outcome);
      else onUnlocked(key.root, key.version, outcome);
    } catch (error) {
      if (signal.aborted) return;
      appCodes.refused(errorCode(error));
      setMessage(
        errorCode(error) === "TENANT_LOCK_PASSWORD_PAUSED"
          ? lockCopy.unlockPaused(status.passwordPausedUntil)
          : errorText(error, lockCopy.unlockWrong)
      );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function unlockPassword(signal: AbortSignal) {
    const challenge = await issuePasswordUnlockChallenge({ cellId: status.cellId });
    signal.throwIfAborted();
    const prepared = await preparePasswordUnlock({
      password: secret,
      cellId: status.cellId,
      version: status.rootKeyVersion ?? 1,
      challenge,
    });
    if (!prepared) return null;
    signal.throwIfAborted();
    const served = await unlockWithPasswordCheck({
      cellId: status.cellId,
      challenge: challenge.challenge,
      signature: prepared.signature,
      ...appCodes.sent(),
    });
    signal.throwIfAborted();
    const root = await prepared.open(served);
    return root && { root, version: served.rootKeyVersion };
  }

  async function unlockCode(signal: AbortSignal) {
    const kind = method === "recovery_code" ? "recovery" : "contact";
    const served = await unlockCodeWrap({
      cellId: status.cellId,
      kind,
      ...appCodes.sent(),
    });
    signal.throwIfAborted();
    const root = await openCodeWrap({
      kind,
      typed: secret,
      wrap: served.wrap,
      keyCheckValue: served.keyCheckValue,
      cellId: status.cellId,
      rootKeyVersion: served.rootKeyVersion,
    });
    return root && { root, version: served.rootKeyVersion };
  }

  async function unlockPasskey(signal: AbortSignal) {
    const result = await unlockPasskeyWrap({ cellId: status.cellId, ...appCodes.sent() }, signal);
    return result.ok ? { root: result.value.root, version: result.value.rootKeyVersion } : null;
  }

  return (
    <Modal open title={title} onClose={close} placement="side" holds={holds}>
      <div className={styles.dialogBody}>
        {!method ? (
          <>
            <p className={styles.detailText}>{lockCopy.unlockBody}</p>
            <div className={styles.methodList}>
              {hasPasskey ? (
                <button
                  type="button"
                  className={styles.choice}
                  onClick={() => void run(unlockPasskey)}
                >
                  <span className={styles.choiceName}>{lockCopy.usePasskey}</span>
                </button>
              ) : null}
              {hasPassword ? (
                <button type="button" className={styles.choice} onClick={() => choose("password")}>
                  <span className={styles.choiceName}>{lockCopy.usePassword}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={styles.choice}
                onClick={() => choose("recovery_code")}
              >
                <span className={styles.choiceName}>{lockCopy.useRecoveryCode}</span>
              </button>
              {hasContact ? (
                <button
                  type="button"
                  className={styles.choice}
                  onClick={() => choose("contact_code")}
                >
                  <span className={styles.choiceName}>{lockCopy.useContactCode}</span>
                </button>
              ) : null}
              {children?.(busy)}
              {onLost ? (
                <button
                  type="button"
                  className={styles.choice}
                  onClick={() => {
                    if (gate.restart()) onLost();
                  }}
                >
                  <span className={styles.choiceName}>{lockCopy.lostAll}</span>
                </button>
              ) : null}
            </div>
            <TotpGate status={status} codes={appCodes} />
            <StatusMessage message={message ?? (busy ? lockCopy.unlocking : null)} />
            <div className={styles.dialogActions}>
              <Button variant="ghost" size="dialog" onClick={close}>
                {lockCopy.cancel}
              </Button>
            </div>
          </>
        ) : (
          <form
            className={styles.dialogBody}
            onSubmit={(event) => {
              event.preventDefault();
              void run(method === "password" ? unlockPassword : unlockCode);
            }}
          >
            <TextField
              label={
                method === "password" ? lockCopy.passwordUnlockLabel : lockCopy.codeUnlockLabel
              }
              type={method === "password" ? "password" : "text"}
              code={method !== "password"}
              value={secret}
              onChange={(event) => setSecret(event.currentTarget.value)}
              autoComplete={method === "password" ? "current-password" : "off"}
              required
            />
            <TotpGate status={status} codes={appCodes} required />
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" type="submit" working={busy}>
                {busy ? lockCopy.unlocking : lockCopy.unlockAction}
              </Button>
              <Button
                variant="ghost"
                size="dialog"
                onClick={() => (gate.sent ? close() : choose(null))}
              >
                {gate.sent ? lockCopy.cancel : lockCopy.back}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

function ManagePassword({
  status,
  root,
  version,
  email,
  gate,
  onDone,
  onCancel,
}: {
  status: LockStatus;
  root: Uint8Array;
  version: number;
  email: string | null;
  gate: LockGate;
  /** With an `error`, the method may be saved although the answer does not say so. */
  onDone: (error?: unknown, credentialId?: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const appCodes = useAppCodes(status);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (password !== again) {
      setMessage(lockCopy.passwordMismatch);
      return;
    }
    const strength = passwordStrength(password, status.passwordFloorGuesses, email ? [email] : []);
    if (!strength.acceptable) {
      setMessage(lockCopy.passwordWeak);
      return;
    }
    const signal = gate.signal();
    setBusy(true);
    setMessage(null);
    try {
      const enrolled = await enrolPassword({ password, root, cellId: status.cellId, version });
      signal.throwIfAborted();
      const args: CeremonyArguments["enrolLockWrap"] = {
        method: "password",
        wrap: enrolled.wrap,
        credentialId: null,
        prfSalt: null,
        password: {
          salt: enrolled.salt,
          memoryKiB: enrolled.memoryKiB,
          iterations: enrolled.iterations,
          parallelism: enrolled.parallelism,
          checkPublicKey: enrolled.checkPublicKey,
        },
        codeKey: null,
      };
      await submitWrap({
        cellId: status.cellId,
        clock: status,
        seed: ceremonySeed(root, status.cellId, version),
        arguments: args,
        ...appCodes.sent(),
        gate,
      });
      if (signal.aborted) return;
      appCodes.passed();
      await onDone();
    } catch (error) {
      if (signal.aborted) return;
      appCodes.refused(errorCode(error));
      if (mayBeSaved(error)) return onDone(error);
      setMessage(errorText(error, lockCopy.addMethodFailed));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <form className={styles.dialogBody} onSubmit={(event) => void submit(event)}>
      <TextField
        label={lockCopy.passwordLabel}
        type="password"
        value={password}
        onChange={(event) => setPassword(event.currentTarget.value)}
        autoComplete="new-password"
        required
      />
      <TextField
        label={lockCopy.passwordAgainLabel}
        type="password"
        value={again}
        onChange={(event) => setAgain(event.currentTarget.value)}
        autoComplete="new-password"
        required
      />
      <TotpGate status={status} codes={appCodes} required />
      <StatusMessage message={message} />
      <div className={styles.dialogActions}>
        <Button variant="primary" size="dialog" type="submit" working={busy}>
          {busy ? lockCopy.passwordSetting : lockCopy.passwordSet}
        </Button>
        <Button variant="ghost" size="dialog" onClick={onCancel} disabled={gate.sent}>
          {lockCopy.back}
        </Button>
      </div>
    </form>
  );
}

function ManagePasskey({
  status,
  root,
  version,
  gate,
  onDone,
  onCancel,
}: {
  status: LockStatus;
  root: Uint8Array;
  version: number;
  gate: LockGate;
  /** With an `error`, the method may be saved although the answer does not say so. */
  onDone: (error?: unknown, credentialId?: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [passkeys, setPasskeys] = useState<PasskeyView[] | null>(null);
  const [passkeyCandidates, setPasskeyCandidates] = useState<PasskeyEnrolmentCandidate[]>([]);
  const appCodes = useAppCodes(status);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void Promise.all([readFactors(), passkeyEnrolmentCandidates({ cellId: status.cellId })]).then(
      ([factors, candidates]) => {
        if (live) {
          setPasskeys(factors.card.passkeys.filter((passkey) => passkey.status.state === "active"));
          setPasskeyCandidates(candidates);
        }
      },
      () => {
        if (live) setMessage(lockCopy.addMethodFailed);
      }
    );
    return () => {
      live = false;
    };
  }, [status.cellId]);

  async function enrol(passkey: PasskeyView) {
    if (busy) return;
    const signal = gate.signal();
    setBusy(true);
    setMessage(null);
    try {
      const enrolled = await enrolPasskeyWrap(
        {
          credentialId: passkey.credentialId,
          root,
          cellId: status.cellId,
          version,
        },
        signal
      );
      signal.throwIfAborted();
      if (!enrolled.ok) {
        setMessage(lockCopy.passkeyFailed);
        return;
      }
      const args: CeremonyArguments["enrolLockWrap"] = {
        method: "prf_passkey",
        wrap: enrolled.value.wrap,
        credentialId: enrolled.value.credentialId,
        prfSalt: enrolled.value.prfSalt,
        password: null,
        codeKey: null,
      };
      await submitWrap({
        cellId: status.cellId,
        clock: status,
        seed: ceremonySeed(root, status.cellId, version),
        arguments: args,
        response: enrolled.value.response,
        ...appCodes.sent(),
        gate,
      });
      if (signal.aborted) return;
      appCodes.passed();
      await onDone();
    } catch (error) {
      if (signal.aborted) return;
      appCodes.refused(errorCode(error));
      if (mayBeSaved(error)) return onDone(error, passkey.credentialId);
      setMessage(errorText(error, lockCopy.addMethodFailed));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <div className={styles.dialogBody}>
      {passkeys && passkeys.length > 0 ? (
        <div className={styles.methodList}>
          {passkeys.map((passkey) => (
            <button
              type="button"
              key={passkey.id}
              className={styles.choice}
              disabled={passkeyCandidate(passkey, passkeyCandidates).verdict === "denied"}
              onClick={() => void enrol(passkey)}
            >
              <span className={styles.choiceName}>{passkey.name}</span>
              <span className={styles.choiceDetail}>
                {passkeyChoiceDetail(passkey, passkeyCandidates)}
              </span>
            </button>
          ))}
        </div>
      ) : passkeys ? (
        <p className={styles.detailText}>{lockCopy.noPasskeys}</p>
      ) : (
        <p className={styles.detailText}>{lockCopy.working}</p>
      )}
      <TotpGate status={status} codes={appCodes} />
      <StatusMessage message={message ?? (busy ? lockCopy.passkeyWorking : null)} />
      <div className={styles.dialogActions}>
        <Button variant="ghost" size="dialog" onClick={onCancel} disabled={gate.sent}>
          {lockCopy.back}
        </Button>
      </div>
    </div>
  );
}

function ManageCode({
  kind,
  status,
  root,
  version,
  email,
  gate,
  onDone,
  onUnsettled,
  onCancel,
}: {
  kind: "recovery" | "contact";
  status: LockStatus;
  root: Uint8Array;
  version: number;
  email: string | null;
  gate: LockGate;
  onDone: (codeKey: CodeKeyInput) => Promise<void>;
  /** The code may be saved although the answer does not say so. */
  onUnsettled?: (error: unknown, codeKey: CodeKeyInput) => Promise<void>;
  onCancel?: () => void;
}) {
  const [minted, setMinted] = useState<MintedRecovery | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const appCodes = useAppCodes(status);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void mintCodeWrap({
      kind,
      root,
      cellId: status.cellId,
      rootKeyVersion: version,
      tenantId: status.tenantId,
      codeKeyVersion: status.nextCodeKeyVersion,
    }).then((value) => {
      if (live)
        setMinted({
          ...value,
          keyCheckValue: base64url(keyCheckValue(root, status.cellId, version)),
        });
    });
    return () => {
      live = false;
    };
  }, [kind, root, status.cellId, status.tenantId, status.nextCodeKeyVersion, version]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!minted || busy) return;
    const signal = gate.signal();
    setBusy(true);
    setMessage(null);
    try {
      const matches = await savedCodeMatches({
        kind,
        typed,
        wrap: minted.wrap,
        keyCheckValue: minted.keyCheckValue,
        cellId: status.cellId,
        rootKeyVersion: version,
        tenantId: status.tenantId,
        codeKey: minted.codeKey,
      });
      signal.throwIfAborted();
      if (!matches) {
        setMessage(lockCopy.confirmWrong);
        return;
      }
      const args: CeremonyArguments["enrolLockWrap"] = {
        method: kind === "recovery" ? "recovery_code" : "contact_code",
        wrap: minted.wrap,
        credentialId: null,
        prfSalt: null,
        password: null,
        codeKey: minted.codeKey,
      };
      await submitWrap({
        cellId: status.cellId,
        clock: status,
        seed: ceremonySeed(root, status.cellId, version),
        arguments: args,
        savedCodeConfirmed: kind === "recovery",
        ...appCodes.sent(),
        gate,
      });
      if (signal.aborted) return;
      appCodes.passed();
      await onDone(minted.codeKey);
    } catch (error) {
      if (signal.aborted) return;
      appCodes.refused(errorCode(error));
      const taken = errorCode(error) === "CODE_KEY_CHANGE_REFUSED";
      if (onUnsettled && (mayBeSaved(error) || taken)) return onUnsettled(error, minted.codeKey);
      setMessage(errorText(error));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  if (!minted) return <p className={styles.detailText}>{lockCopy.working}</p>;
  const fileText = codeFileText({
    kind,
    email: email ?? "",
    code: minted.code,
    created: new Date(),
  });
  if (!confirming) {
    return (
      <div className={styles.dialogBody}>
        <p className={styles.detailText}>{lockCopy.codeReplaceBody(kind)}</p>
        <div className={styles.codeBox}>
          <p className={styles.code}>{minted.code}</p>
          <div className={styles.codeTools}>
            <Button size="row" onClick={() => copyText(minted.code, setCopied)}>
              {copied ? lockCopy.copied : lockCopy.copy}
            </Button>
            <Button size="row" onClick={() => downloadText(codeFileName(kind), fileText)}>
              {lockCopy.download}
            </Button>
          </div>
        </div>
        <pre className={styles.printable}>{fileText}</pre>
        <div className={styles.dialogActions}>
          <Button variant="primary" size="dialog" onClick={() => setConfirming(true)}>
            {lockCopy.codeSavedContinue}
          </Button>
          {onCancel ? (
            <Button variant="ghost" size="dialog" onClick={onCancel} disabled={gate.sent}>
              {lockCopy.back}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <form className={styles.dialogBody} onSubmit={(event) => void submit(event)}>
      <TextField
        label={lockCopy.codeReplaceConfirm(kind)}
        value={typed}
        onChange={(event) => setTyped(event.currentTarget.value)}
        autoComplete="off"
        code
        required
      />
      <label className={styles.fileInput}>
        {lockCopy.uploadLabel}
        <input
          type="file"
          accept=".txt,text/plain"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (!file) return;
            void file.text().then((text) => {
              const code = codeFromFile(text);
              if (code) setTyped(code);
              else setMessage(lockCopy.codeFileUnreadable);
            });
          }}
        />
      </label>
      <TotpGate status={status} codes={appCodes} required />
      <StatusMessage message={message} />
      <div className={styles.dialogActions}>
        <Button variant="primary" size="dialog" type="submit" working={busy}>
          {busy ? lockCopy.confirming : lockCopy.confirm}
        </Button>
        {onCancel ? (
          <Button
            variant="ghost"
            size="dialog"
            disabled={gate.sent}
            onClick={() => {
              if (gate.restart()) {
                setBusy(false);
                setConfirming(false);
              }
            }}
          >
            {lockCopy.back}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function ManageDialog({
  status,
  root,
  version,
  email,
  onChanged,
  onClose,
}: {
  status: LockStatus;
  root: Uint8Array;
  version: number;
  email: string | null;
  onChanged: () => Promise<LockStatus | null>;
  onClose: () => void;
}) {
  const gate = useLockGate(onClose);
  const [busyWrap, setBusyWrap] = useState<string | null>(null);
  const appCodes = useAppCodes(status);
  const [message, setMessage] = useState<string | null>(null);
  const [mode, setMode] = useState<
    "list" | "checking" | "password" | "passkey" | "recovery" | "contact"
  >("list");
  const seed = ceremonySeed(root, status.cellId, version);

  async function remove(wrapId: string) {
    if (busyWrap) return;
    const signal = gate.signal();
    setBusyWrap(wrapId);
    setMessage(null);
    try {
      const args = { wrapId };
      const proof = await proofFor({
        cellId: status.cellId,
        operation: "removeLockWrap",
        arguments: args,
        seed,
        clock: status,
        signal,
      });
      if (signal.aborted) return;
      await gate.send(() =>
        removeLockWrap({
          cellId: status.cellId,
          wrapId,
          proof,
          ...appCodes.sent(),
        })
      );
      if (signal.aborted) return;
      appCodes.passed();
      await onChanged();
    } catch (error) {
      if (signal.aborted) return;
      appCodes.refused(errorCode(error));
      if (mayBeSaved(error))
        return done(error, (fresh) => !fresh.wraps.some((wrap) => wrap.wrapId === wrapId));
      setMessage(errorText(error));
    } finally {
      if (!signal.aborted) setBusyWrap(null);
    }
  }

  function choose(next: typeof mode) {
    if (!gate.restart()) return;
    setBusyWrap(null);
    setMessage(null);
    setMode(next);
  }

  /** Every saved method has a new wrap, also one that replaces another. */
  function hasNewWrap(method: LockStatus["wraps"][number]["method"], credentialId?: string) {
    return (fresh: LockStatus) =>
      fresh.wraps.some(
        (wrap) =>
          wrap.method === method &&
          (!credentialId || wrap.credentialId === credentialId) &&
          !status.wraps.some((before) => before.wrapId === wrap.wrapId)
      );
  }

  /** Reads the methods after a change. With an `error`, the read tells whether it was saved. */
  async function done(
    error?: unknown,
    saved: (fresh: LockStatus) => boolean = () => false,
    notYet: string = lockCopy.notSavedYet
  ) {
    // A new version would mint another code while the saved one was still on screen.
    choose("checking");
    const signal = gate.signal();
    const fresh = await onChanged();
    if (signal.aborted) return;
    setMode("list");
    if (error === undefined || (fresh && saved(fresh))) return;
    setMessage(lostReply(error) && fresh ? notYet : errorText(error));
  }

  return (
    <Modal
      open
      title={lockCopy.manageTitle}
      onClose={gate.close}
      placement="side"
      holds={mode === "recovery" || mode === "contact" || mode === "checking"}
    >
      <div className={styles.dialogBody}>
        {mode === "checking" ? (
          <p className={styles.status} role="status">
            {lockCopy.working}
          </p>
        ) : mode === "password" ? (
          <ManagePassword
            status={status}
            root={root}
            version={version}
            email={email}
            gate={gate}
            onDone={(error) => done(error, hasNewWrap("password"))}
            onCancel={() => choose("list")}
          />
        ) : mode === "passkey" ? (
          <ManagePasskey
            status={status}
            root={root}
            version={version}
            gate={gate}
            onDone={(error, credentialId) => done(error, hasNewWrap("prf_passkey", credentialId))}
            onCancel={() => choose("list")}
          />
        ) : mode === "recovery" || mode === "contact" ? (
          <ManageCode
            kind={mode}
            status={status}
            root={root}
            version={version}
            email={email}
            gate={gate}
            onDone={() => done()}
            onUnsettled={(error, key) =>
              done(error, (fresh) => holdsCode(fresh, key), lockCopy.newCodeNotConfirmed)
            }
            onCancel={() => choose("list")}
          />
        ) : (
          <>
            <p className={styles.detailText}>{lockCopy.methodsTitle}</p>
            <div className={styles.methodList}>
              {status.wraps.map((wrap) => (
                <div className={styles.row} key={wrap.wrapId}>
                  <div className={styles.text}>
                    <span className={styles.title}>
                      {wrap.method === "password"
                        ? lockCopy.passwordRow
                        : wrap.method === "recovery_code"
                          ? lockCopy.recoveryRow
                          : wrap.method === "contact_code"
                            ? lockCopy.contactRow
                            : lockCopy.passkeyRow(wrap.passkeyName)}
                    </span>
                    {wrap.passkeyRevoked ? (
                      <span className={styles.meta}>{lockCopy.revokedPasskey}</span>
                    ) : null}
                  </div>
                  <Button
                    size="row"
                    working={busyWrap === wrap.wrapId}
                    onClick={() => void remove(wrap.wrapId)}
                  >
                    {busyWrap === wrap.wrapId ? lockCopy.removing : lockCopy.remove}
                  </Button>
                </div>
              ))}
            </div>
            <TotpGate status={status} codes={appCodes} />
            <div className={styles.methodList}>
              <Button size="row" disabled={gate.sent} onClick={() => choose("password")}>
                {lockCopy.addPassword}
              </Button>
              <Button size="row" disabled={gate.sent} onClick={() => choose("passkey")}>
                {lockCopy.addPasskey}
              </Button>
              <Button size="row" disabled={gate.sent} onClick={() => choose("recovery")}>
                {lockCopy.replaceRecovery}
              </Button>
              <Button size="row" disabled={gate.sent} onClick={() => choose("contact")}>
                {lockCopy.replaceContact}
              </Button>
            </div>
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" onClick={gate.close} disabled={gate.sent}>
                {lockCopy.done}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Home's tenant-lock section and the setup, unlock and manage dialogs. */
function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.fact}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/** A live request's facts, each read from the server's wait at render time. */
export function WaitFacts({ wait }: { wait: TenantLockWait }) {
  const useFrom = lockCopy.waitUseFrom[wait.operation];
  return (
    <dl className={styles.facts}>
      <Fact label={lockCopy.factRequest} value={lockCopy.waitOperation[wait.operation]} />
      <Fact label={lockCopy.factState} value={lockCopy.waitState[wait.state]} />
      <Fact label={lockCopy.factAsked} value={dayMonthTime(wait.requestedAt)} />
      <Fact label={lockCopy.factRunsFrom} value={dayMonthTime(wait.dueAt)} />
      <Fact label={lockCopy.factCloses} value={dayMonthTime(wait.closesAt)} />
      {wait.state === "matured" && useFrom ? (
        <Fact label={lockCopy.factUseFrom} value={useFrom} />
      ) : null}
    </dl>
  );
}

/**
 * The path for an owner without any unlock secret: it states what the request costs, then starts
 * it, passing the emailed code and the passkey or app check the server asks for on the way.
 */
export function LostDialog({
  status,
  operation: fixed,
  email,
  onStarted,
  refreshWait = readLockStatus,
  onClose,
  onSignedOut,
}: {
  status: LockStatus;
  operation?: HomeWaitOperation;
  email: string | null;
  onStarted: (wait: TenantLockWait) => void;
  refreshWait?: () => Promise<LockStatus | null>;
  onClose: () => void;
  onSignedOut: () => void;
}) {
  const [operation, setOperation] = useState<HomeWaitOperation | null>(fixed ?? null);
  const [proof, setProof] = useState<"factor_check" | "mailbox" | null>(null);
  const gate = useLockGate(onClose);
  const [message, setMessage] = useState<string | null>(null);
  const [started, setStarted] = useState<TenantLockWait | null>(null);
  const [openedAt] = useState(() => Date.now());
  const runsFrom =
    status.waitHours === null
      ? lockCopy.waitLengthUnknown
      : dayMonthTime(new Date(openedAt + status.waitHours * 3_600_000).toISOString());

  async function start() {
    if (!operation || !gate.restart()) return;
    const signal = gate.signal();
    setMessage(null);
    try {
      const wait = await gate.send(() => startLockWait({ operation }));
      if (!wait || !gate.active()) return;
      setStarted(wait);
      onStarted(wait);
    } catch (error) {
      if (!gate.active()) return;
      if (lostReply(error)) {
        setMessage(lockCopy.lostReply);
        const current = await refreshWait().catch(() => null);
        if (
          !signal.aborted &&
          current?.cellId === status.cellId &&
          current.sessionId === status.sessionId
        ) {
          if (current.wait?.operation === operation) setStarted(current.wait);
          else setMessage(lockCopy.notSavedYet);
        }
        return;
      }
      const code = errorCode(error);
      if (code === "FACTOR_CHECK_REQUIRED") setProof("factor_check");
      else if (code === "EMAIL_CHECK_REQUIRED") setProof("mailbox");
      else if (code === "EXOMEM_SESSION_INVALID") onSignedOut();
      else setMessage(errorText(error));
    }
  }

  if (proof) {
    return (
      <ProofDialog
        need={proof}
        email={email}
        onProved={() => {
          setProof(null);
          void start();
        }}
        onClose={() => setProof(null)}
        onSignedOut={onSignedOut}
      />
    );
  }

  return (
    <Modal open title={lockCopy.waitTitle} onClose={gate.close} placement="side">
      <div className={styles.dialogBody}>
        {started ? (
          <>
            <p className={styles.status} role="status">
              {lockCopy.waitStarted}
            </p>
            <WaitFacts wait={started} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" onClick={gate.close}>
                {lockCopy.done}
              </Button>
            </div>
          </>
        ) : !operation ? (
          <div className={styles.methodList}>
            {HOME_WAIT_OPERATIONS.map((choice) => (
              <button
                key={choice}
                type="button"
                className={styles.choice}
                onClick={() => setOperation(choice)}
              >
                <span className={styles.choiceName}>{lockCopy.waitOperation[choice]}</span>
              </button>
            ))}
          </div>
        ) : (
          <>
            <dl className={styles.facts}>
              <Fact label={lockCopy.factRequest} value={lockCopy.waitOperation[operation]} />
              <Fact label={lockCopy.factRunsFrom} value={runsFrom} />
              <Fact label={lockCopy.factCancelledBy} value={lockCopy.cancelledByValue} />
              <Fact label={lockCopy.factCellLocks} value={lockCopy.cellLocksValue} />
              <Fact label={lockCopy.factNeeds} value={lockCopy.needsValue} />
              <Fact label={lockCopy.factNoFactor} value={lockCopy.noFactorValue} />
            </dl>
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button
                variant="primary"
                size="dialog"
                working={gate.sent}
                onClick={() => void start()}
              >
                {gate.sent ? lockCopy.startingWait : lockCopy.startWait}
              </Button>
              <Button
                variant="ghost"
                size="dialog"
                disabled={gate.sent}
                onClick={
                  fixed
                    ? gate.close
                    : () => {
                        if (gate.restart()) {
                          setOperation(null);
                          setMessage(null);
                        }
                      }
                }
              >
                {fixed ? lockCopy.cancel : lockCopy.back}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export function TenantLockHome({
  enabled,
  email,
  onSignedOut,
  notices = [],
  onNoticeDismissed = () => {},
  onNoticesStale = () => {},
  revision = 0,
  present,
}: {
  enabled: boolean;
  email: string | null;
  onSignedOut: () => void;
  notices?: LockNotice[];
  onNoticeDismissed?: (noticeId: string) => void;
  /** A cancel answered: its own notice, or the notice of what ran instead, is now to be read. */
  onNoticesStale?: () => void;
  /** A change asks for a fresh read: Home bumps it when an export's unlock gate closes. */
  revision?: number;
  /** Where the section shows: Settings opens it in a pane, which gives way to its dialogs. */
  present?: (lock: { summary: string | null; section: ReactNode; inDialog: boolean }) => ReactNode;
}) {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [dialog, setDialog] = useState<"setup" | "unlock" | "manage" | "lost" | null>(null);
  const [manageAfterUnlock, setManageAfterUnlock] = useState(false);
  const unlockButton = useRef<HTMLButtonElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const [held, hold] = useHeldRoot();
  const [cancelling, setCancelling] = useState(false);
  const [waitNote, setWaitNote] = useState<WaitCancel>("none");

  const refresh = useCallback(async (): Promise<LockStatus | null> => {
    try {
      const status = await readLockStatus();
      setRead({ state: "ready", status, stale: false });
      setWaitNote((note) =>
        note === "unknown" || note === "failed" ? (status.wait ? "failed" : "none") : note
      );
      return status;
    } catch (error) {
      if (
        error instanceof HostedBrowserError &&
        (error.status === 404 || error.code === "NOT_FOUND")
      ) {
        setRead({ state: "off" });
        return null;
      }
      if (errorCode(error) === "EXOMEM_SESSION_INVALID") onSignedOut();
      setRead((current) =>
        current.state === "ready" ? { ...current, stale: true } : { state: "failed" }
      );
      return null;
    }
  }, [onSignedOut]);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    queueMicrotask(() => {
      if (live) void refresh();
    });
    return () => {
      live = false;
    };
  }, [enabled, refresh, revision]);

  if (!enabled || read.state === "off") return null;
  const status = read.state === "ready" ? read.status : null;
  // A root unwrapped for another cell (before a re-key, say) opens nothing here.
  const unlocked = held && held.cellId === status?.cellId ? held : null;

  const openManage = () => {
    if (unlocked) setDialog("manage");
    else {
      setManageAfterUnlock(true);
      setDialog("unlock");
    }
  };

  // Locked, the unlock itself cancels the request (see UnlockDialog); unlocked, it signs here.
  const cancelRequest = async () => {
    if (!status) return;
    if (!unlocked) {
      setDialog("unlock");
      return;
    }
    setCancelling(true);
    let outcome: WaitCancel;
    try {
      outcome = await cancelWaitWithRoot(status, unlocked.root, unlocked.version);
    } catch (error) {
      if (errorCode(error) === "EXOMEM_SESSION_INVALID") onSignedOut();
      outcome = lostReply(error) ? "unknown" : "failed";
    }
    setCancelling(false);
    waitCancelAnswered(outcome);
    await refresh();
  };

  const waitCancelAnswered = (outcome: WaitCancel) => {
    setWaitNote(outcome);
    if (outcome === "cancelled" || outcome === "nothingLive") onNoticesStale();
  };

  const section = (
    <Section title={lockCopy.sectionTitle}>
      <TenantLockNoticeRows notices={notices} onDismissed={onNoticeDismissed} />
      {read.state === "ready" && read.stale ? (
        <div className={styles.row}>
          <div className={styles.text}>
            <span className={styles.meta} role="status">
              {lockCopy.notCurrent}
            </span>
          </div>
          <Button size="row" onClick={() => void refresh()}>
            {lockCopy.retry}
          </Button>
        </div>
      ) : null}
      {read.state === "loading" ? null : read.state === "failed" || !status ? (
        <div className={styles.row}>
          <div className={styles.text}>
            <span className={styles.body}>{lockCopy.readFailed}</span>
          </div>
          <Button size="row" onClick={() => void refresh()}>
            {lockCopy.retry}
          </Button>
        </div>
      ) : status.enabled ? (
        <>
          <div className={styles.row}>
            <div className={styles.text}>
              <span className={styles.title}>{lockCopy.onTitle}</span>
              <span className={styles.body}>
                {unlocked ? lockCopy.unlockedBody : lockCopy.lockedBody}
              </span>
            </div>
            <div className={styles.actions}>
              {!unlocked ? (
                <Button
                  ref={unlockButton}
                  size="row"
                  variant="primary"
                  onClick={() => setDialog("unlock")}
                >
                  {lockCopy.unlock}
                </Button>
              ) : null}
              <Button ref={manageButton} size="row" onClick={openManage}>
                {lockCopy.manage}
              </Button>
            </div>
          </div>
          {status.wait ? (
            <div className={styles.row}>
              <div className={styles.text}>
                <span className={styles.title}>{lockCopy.waitTitle}</span>
                <WaitFacts wait={status.wait} />
              </div>
              <Button size="row" working={cancelling} onClick={() => void cancelRequest()}>
                {cancelling ? lockCopy.cancellingWait : lockCopy.cancelWait}
              </Button>
            </div>
          ) : null}
          {waitNote === "none" ? null : (
            <p
              className={`${styles.status} ${waitNote === "cancelled" ? "" : styles.statusAlert}`}
              role={waitNote === "cancelled" ? "status" : "alert"}
            >
              {waitNote === "cancelled"
                ? lockCopy.waitCancelled
                : waitNote === "nothingLive"
                  ? lockCopy.nothingWaiting
                  : waitNote === "unknown"
                    ? lockCopy.lostReply
                    : lockCopy.cancelFailed}
            </p>
          )}
        </>
      ) : (
        <div className={styles.offer}>
          <p>{lockCopy.offBody}</p>
          <p>{lockCopy.offWarning}</p>
          <Button size="dialog" variant="primary" onClick={() => setDialog("setup")}>
            {status.ceremonyKeyRegistered ? lockCopy.continueSetup : lockCopy.start}
          </Button>
        </div>
      )}
    </Section>
  );

  const summary = !status
    ? null
    : !status.enabled
      ? lockCopy.summaryOff
      : status.wait
        ? lockCopy.summaryWait[status.wait.state](
            shortDateTime(
              status.wait.state === "waiting" ? status.wait.dueAt : status.wait.closesAt
            )
          )
        : lockCopy.summaryOn;
  return (
    <>
      {present ? present({ summary, section, inDialog: dialog !== null }) : section}
      {dialog === "setup" && status ? (
        <SetupDialog
          status={status}
          email={email}
          onDone={refresh}
          onClose={() => {
            setDialog(null);
            const toUnlock = () => focusAfterRender(() => unlockButton.current);
            if (status.enabled) toUnlock();
            // After a lost reply the lock can be on. Unlock then replaces the focused button.
            void refresh().then((fresh) => fresh?.enabled && toUnlock());
          }}
        />
      ) : null}
      {dialog === "unlock" && status ? (
        <UnlockDialog
          status={status}
          title={status.wait ? lockCopy.cancelTitle : lockCopy.unlockTitle}
          onUnlocked={(root, version, waitCancel) => {
            hold({ cellId: status.cellId, root, version });
            setDialog(manageAfterUnlock ? "manage" : null);
            if (!manageAfterUnlock) focusAfterRender(() => manageButton.current);
            setManageAfterUnlock(false);
            waitCancelAnswered(waitCancel);
            // A locked app's pair just lifted its lock, so the status must say so before Manage.
            if (waitCancel !== "none" || status.totpLocked) void refresh();
          }}
          refreshWait={refresh}
          onLost={status.wait ? undefined : () => setDialog("lost")}
          onClose={(outcome) => {
            setDialog(null);
            setManageAfterUnlock(false);
            if (outcome) {
              waitCancelAnswered(outcome);
              if (outcome !== "unknown") void refresh();
            }
          }}
        />
      ) : null}
      {dialog === "lost" && status ? (
        <LostDialog
          status={status}
          email={email}
          refreshWait={refresh}
          onStarted={() => {
            setWaitNote("none");
            onNoticesStale();
            void refresh();
          }}
          onClose={() => setDialog(null)}
          onSignedOut={onSignedOut}
        />
      ) : null}
      {dialog === "manage" && status && unlocked ? (
        <ManageDialog
          status={status}
          root={unlocked.root}
          version={unlocked.version}
          email={email}
          onChanged={refresh}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
