"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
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
import { passEmailCheck, readFactors, refusalCode, sendEmailCheck } from "../_factors/factor-api";
import { signCeremonyProof, type LockCeremonyOperation } from "./ceremony";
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
  enableTenantLock,
  enrolLockWrap,
  issueLockChallenge,
  issuePasswordUnlockChallenge,
  passkeyEnrolmentCandidates,
  readLockStatus,
  registerLockCeremonyKey,
  removeLockWrap,
  unlockCodeWrap,
  unlockWithPasswordCheck,
  type LockStatus,
  type PasskeyEnrolmentCandidate,
} from "./lock-api";
import { enrolPasskeyWrap, unlockPasskeyWrap } from "./passkey-prf";
import { enrolPassword, passwordStrength, preparePasswordUnlock } from "./password";
import styles from "./lock.module.css";

type Read =
  | { state: "loading" }
  | { state: "off" }
  | { state: "failed" }
  | { state: "ready"; status: LockStatus };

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

function errorCode(error: unknown): string | null {
  return error instanceof HostedBrowserError ? error.code : refusalCode(error);
}

function errorText(error: unknown, fallback = lockCopy.failed): string {
  const mapped = refusalCopy(errorCode(error));
  if (mapped) return mapped;
  if (errorCode(error) === "TENANT_LOCK_PASSWORD_PAUSED") return lockCopy.unlockPaused(null);
  if (errorCode(error) === "PASSKEY_DENIED" && error instanceof Error) return error.message;
  return fallback;
}

async function proofFor<O extends LockCeremonyOperation>(input: {
  cellId: string;
  operation: O;
  arguments: CeremonyArguments[O];
  seed: Uint8Array;
}): Promise<CeremonyProof> {
  const issued = await issueLockChallenge({
    cellId: input.cellId,
    operation: input.operation,
    arguments: input.arguments,
  });
  return signCeremonyProof({
    operation: input.operation,
    arguments: input.arguments,
    cellId: input.cellId,
    sessionId: issued.sessionId,
    challenge: issued.challenge,
    ceremonySeed: input.seed,
  });
}

async function submitWrap(input: {
  cellId: string;
  seed: Uint8Array;
  arguments: CeremonyArguments["enrolLockWrap"];
  savedCodeConfirmed?: boolean;
  response?: AuthenticationResponseJSON | null;
  totpCode?: string | null;
}): Promise<void> {
  const proof = await proofFor({
    cellId: input.cellId,
    operation: "enrolLockWrap",
    arguments: input.arguments,
    seed: input.seed,
  });
  await enrolLockWrap({
    cellId: input.cellId,
    arguments: input.arguments,
    savedCodeConfirmed: input.savedCodeConfirmed === true,
    response: input.response ?? null,
    proof,
    totpCode: input.totpCode ?? null,
  });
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

function StatusMessage({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className={`${styles.status} ${styles.statusAlert}`} role="alert">
      {message}
    </p>
  );
}

function TotpGate({
  status,
  value,
  onChange,
  required = false,
}: {
  status: LockStatus;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  if (!status.totpRequired) return null;
  if (status.totpLocked) return <p className={styles.detailText}>{lockCopy.totpLockedBody}</p>;
  return (
    <TextField
      label={lockCopy.totpLabel}
      hint={lockCopy.totpHint}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
      inputMode="numeric"
      autoComplete="one-time-code"
      required={required}
    />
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
  onDone: () => Promise<void>;
  onClose: () => void;
}) {
  const interrupted = status.ceremonyKeyRegistered && !status.enabled && status.wraps.length > 0;
  const [step, setStep] = useState<SetupStep>(interrupted ? "restart" : "warning");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [typedCode, setTypedCode] = useState("");
  const [password, setPassword] = useState("");
  const [passwordAgain, setPasswordAgain] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [totpCode, setTotpCode] = useState("");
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
        seed: current.seed,
        arguments: args,
        savedCodeConfirmed: true,
        totpCode: status.totpRequired ? totpCode : null,
      });
      setTotpCode("");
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
        seed: current.seed,
        arguments: args,
        totpCode: status.totpRequired ? totpCode : null,
      });
      setTotpCode("");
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
        seed: current.seed,
        arguments: args,
        response: enrolled.value.response,
        totpCode: status.totpRequired ? totpCode : null,
      });
      setTotpCode("");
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
        await passEmailCheck(emailCode);
        const args = {
          recipient: await escrowRecipient(current.root, status.cellId, current.version),
          codeKeys: current.codeKeys,
        };
        const proof = await proofFor({
          cellId: status.cellId,
          operation: "firstTenantLockedStatement",
          arguments: args,
          seed: current.seed,
        });
        await enableTenantLock({
          cellId: status.cellId,
          ...args,
          proof,
          totpCode: status.totpRequired ? totpCode : null,
        });
        await onDone();
        setStep("done");
      },
      (error) => (errorCode(error) === "FACTOR_REFUSED" ? lockCopy.emailWrong : null)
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
    <Modal open title={title} onClose={onClose} width={420} placement="top">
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
                <Button size="detail" onClick={() => copyText(setup.recovery.code, setCopied)}>
                  {copied ? lockCopy.copied : lockCopy.copy}
                </Button>
                <Button
                  size="detail"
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
            <TotpGate status={status} value={totpCode} onChange={setTotpCode} required />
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
            <TotpGate status={status} value={totpCode} onChange={setTotpCode} required />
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
            <TotpGate status={status} value={totpCode} onChange={setTotpCode} />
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
            <TotpGate status={status} value={totpCode} onChange={setTotpCode} required />
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" type="submit" working={busy !== null}>
                {busy ? lockCopy.emailChecking : lockCopy.emailCheck}
              </Button>
              <Button
                variant="ghost"
                size="dialog"
                onClick={() => {
                  setMessage(null);
                  sendEmail();
                }}
              >
                {lockCopy.resend}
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

function UnlockDialog({
  status,
  onUnlocked,
  onClose,
}: {
  status: LockStatus;
  onUnlocked: (root: Uint8Array, version: number) => void;
  onClose: () => void;
}) {
  const [method, setMethod] = useState<"password" | "recovery_code" | "contact_code" | null>(null);
  const [secret, setSecret] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const hasPasskey = status.wraps.some(
    (wrap) => wrap.method === "prf_passkey" && !wrap.passkeyRevoked
  );
  const hasPassword = status.wraps.some((wrap) => wrap.method === "password");
  const hasContact = status.wraps.some((wrap) => wrap.method === "contact_code");

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await work();
    } catch (error) {
      setMessage(
        errorCode(error) === "TENANT_LOCK_PASSWORD_PAUSED"
          ? lockCopy.unlockPaused(status.passwordPausedUntil)
          : errorText(error, lockCopy.unlockWrong)
      );
    } finally {
      setBusy(false);
    }
  }

  async function unlockPassword(event?: FormEvent) {
    event?.preventDefault();
    await run(async () => {
      const challenge = await issuePasswordUnlockChallenge({ cellId: status.cellId });
      const version = status.rootKeyVersion ?? 1;
      const prepared = await preparePasswordUnlock({
        password: secret,
        cellId: status.cellId,
        version,
        challenge,
      });
      if (!prepared) {
        setMessage(lockCopy.unlockWrong);
        return;
      }
      const served = await unlockWithPasswordCheck({
        cellId: status.cellId,
        challenge: challenge.challenge,
        signature: prepared.signature,
        totpCode: status.totpRequired ? totpCode : null,
      });
      const root = await prepared.open(served);
      if (!root) {
        setMessage(lockCopy.unlockWrong);
        return;
      }
      onUnlocked(root, served.rootKeyVersion);
    });
  }

  async function unlockCode(event?: FormEvent) {
    event?.preventDefault();
    if (!method || method === "password") return;
    const kind = method === "recovery_code" ? "recovery" : "contact";
    await run(async () => {
      const served = await unlockCodeWrap({
        cellId: status.cellId,
        kind,
        totpCode: status.totpRequired ? totpCode : null,
      });
      const root = await openCodeWrap({
        kind,
        typed: secret,
        wrap: served.wrap,
        keyCheckValue: served.keyCheckValue,
        cellId: status.cellId,
        rootKeyVersion: served.rootKeyVersion,
      });
      if (!root) {
        setMessage(lockCopy.unlockWrong);
        return;
      }
      onUnlocked(root, served.rootKeyVersion);
    });
  }

  async function unlockPasskey() {
    await run(async () => {
      const result = await unlockPasskeyWrap({
        cellId: status.cellId,
        totpCode: status.totpRequired ? totpCode : null,
      });
      if (!result.ok) {
        setMessage(lockCopy.unlockWrong);
        return;
      }
      onUnlocked(result.value.root, result.value.rootKeyVersion);
    });
  }

  return (
    <Modal open title={lockCopy.unlockTitle} onClose={onClose} width={420} placement="top">
      <div className={styles.dialogBody}>
        {!method ? (
          <>
            <p className={styles.detailText}>{lockCopy.unlockBody}</p>
            <div className={styles.methodList}>
              {hasPasskey ? (
                <button
                  type="button"
                  className={styles.choice}
                  onClick={() => void unlockPasskey()}
                >
                  <span className={styles.choiceName}>{lockCopy.usePasskey}</span>
                </button>
              ) : null}
              {hasPassword ? (
                <button
                  type="button"
                  className={styles.choice}
                  onClick={() => setMethod("password")}
                >
                  <span className={styles.choiceName}>{lockCopy.usePassword}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={styles.choice}
                onClick={() => setMethod("recovery_code")}
              >
                <span className={styles.choiceName}>{lockCopy.useRecoveryCode}</span>
              </button>
              {hasContact ? (
                <button
                  type="button"
                  className={styles.choice}
                  onClick={() => setMethod("contact_code")}
                >
                  <span className={styles.choiceName}>{lockCopy.useContactCode}</span>
                </button>
              ) : null}
            </div>
            <TotpGate status={status} value={totpCode} onChange={setTotpCode} />
          </>
        ) : (
          <form
            className={styles.dialogBody}
            onSubmit={(event) =>
              void (method === "password" ? unlockPassword(event) : unlockCode(event))
            }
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
            <TotpGate status={status} value={totpCode} onChange={setTotpCode} required />
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" type="submit" working={busy}>
                {busy ? lockCopy.unlocking : lockCopy.unlockAction}
              </Button>
              <Button variant="ghost" size="dialog" onClick={() => setMethod(null)}>
                {lockCopy.back}
              </Button>
            </div>
          </form>
        )}
        {!method ? <StatusMessage message={message ?? (busy ? lockCopy.unlocking : null)} /> : null}
      </div>
    </Modal>
  );
}

function ManagePassword({
  status,
  root,
  version,
  email,
  onDone,
  onCancel,
}: {
  status: LockStatus;
  root: Uint8Array;
  version: number;
  email: string | null;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== again) {
      setMessage(lockCopy.passwordMismatch);
      return;
    }
    const strength = passwordStrength(password, status.passwordFloorGuesses, email ? [email] : []);
    if (!strength.acceptable) {
      setMessage(lockCopy.passwordWeak);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const enrolled = await enrolPassword({ password, root, cellId: status.cellId, version });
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
        seed: ceremonySeed(root, status.cellId, version),
        arguments: args,
        totpCode: status.totpRequired ? totpCode : null,
      });
      setTotpCode("");
      await onDone();
    } catch (error) {
      setMessage(errorText(error, lockCopy.addMethodFailed));
    } finally {
      setBusy(false);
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
      <TotpGate status={status} value={totpCode} onChange={setTotpCode} required />
      <StatusMessage message={message} />
      <div className={styles.dialogActions}>
        <Button variant="primary" size="dialog" type="submit" working={busy}>
          {busy ? lockCopy.passwordSetting : lockCopy.passwordSet}
        </Button>
        <Button variant="ghost" size="dialog" onClick={onCancel}>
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
  onDone,
  onCancel,
}: {
  status: LockStatus;
  root: Uint8Array;
  version: number;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const [passkeys, setPasskeys] = useState<PasskeyView[] | null>(null);
  const [passkeyCandidates, setPasskeyCandidates] = useState<PasskeyEnrolmentCandidate[]>([]);
  const [totpCode, setTotpCode] = useState("");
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
    setBusy(true);
    setMessage(null);
    try {
      const enrolled = await enrolPasskeyWrap({
        credentialId: passkey.credentialId,
        root,
        cellId: status.cellId,
        version,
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
        seed: ceremonySeed(root, status.cellId, version),
        arguments: args,
        response: enrolled.value.response,
        totpCode: status.totpRequired ? totpCode : null,
      });
      setTotpCode("");
      await onDone();
    } catch (error) {
      setMessage(errorText(error, lockCopy.addMethodFailed));
    } finally {
      setBusy(false);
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
      <TotpGate status={status} value={totpCode} onChange={setTotpCode} />
      <StatusMessage message={message ?? (busy ? lockCopy.passkeyWorking : null)} />
      <div className={styles.dialogActions}>
        <Button variant="ghost" size="dialog" onClick={onCancel}>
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
  onDone,
  onCancel,
}: {
  kind: "recovery" | "contact";
  status: LockStatus;
  root: Uint8Array;
  version: number;
  email: string | null;
  onDone: (codeKey: CodeKeyInput) => Promise<void>;
  onCancel?: () => void;
}) {
  const [minted, setMinted] = useState<MintedRecovery | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [totpCode, setTotpCode] = useState("");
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
        seed: ceremonySeed(root, status.cellId, version),
        arguments: args,
        savedCodeConfirmed: kind === "recovery",
        totpCode: status.totpRequired ? totpCode : null,
      });
      setTotpCode("");
      await onDone(minted.codeKey);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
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
            <Button size="detail" onClick={() => copyText(minted.code, setCopied)}>
              {copied ? lockCopy.copied : lockCopy.copy}
            </Button>
            <Button size="detail" onClick={() => downloadText(codeFileName(kind), fileText)}>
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
            <Button variant="ghost" size="dialog" onClick={onCancel}>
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
      <TotpGate status={status} value={totpCode} onChange={setTotpCode} required />
      <StatusMessage message={message} />
      <div className={styles.dialogActions}>
        <Button variant="primary" size="dialog" type="submit" working={busy}>
          {busy ? lockCopy.confirming : lockCopy.confirm}
        </Button>
        {onCancel ? (
          <Button variant="ghost" size="dialog" onClick={() => setConfirming(false)}>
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
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [busyWrap, setBusyWrap] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [mode, setMode] = useState<"list" | "password" | "passkey" | "recovery" | "contact">(
    "list"
  );
  const seed = ceremonySeed(root, status.cellId, version);

  async function remove(wrapId: string) {
    if (busyWrap) return;
    setBusyWrap(wrapId);
    setMessage(null);
    try {
      const args = { wrapId };
      const proof = await proofFor({
        cellId: status.cellId,
        operation: "removeLockWrap",
        arguments: args,
        seed,
      });
      await removeLockWrap({
        cellId: status.cellId,
        wrapId,
        proof,
        totpCode: status.totpRequired ? totpCode : null,
      });
      setTotpCode("");
      await onChanged();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusyWrap(null);
    }
  }

  return (
    <Modal open title={lockCopy.manageTitle} onClose={onClose} width={420} placement="top">
      <div className={styles.dialogBody}>
        {mode === "password" ? (
          <ManagePassword
            status={status}
            root={root}
            version={version}
            email={email}
            onDone={async () => {
              await onChanged();
              setMode("list");
            }}
            onCancel={() => setMode("list")}
          />
        ) : mode === "passkey" ? (
          <ManagePasskey
            status={status}
            root={root}
            version={version}
            onDone={async () => {
              await onChanged();
              setMode("list");
            }}
            onCancel={() => setMode("list")}
          />
        ) : mode === "recovery" || mode === "contact" ? (
          <ManageCode
            kind={mode}
            status={status}
            root={root}
            version={version}
            email={email}
            onDone={async () => {
              await onChanged();
              setMode("list");
            }}
            onCancel={() => setMode("list")}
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
                    size="detail"
                    working={busyWrap === wrap.wrapId}
                    onClick={() => void remove(wrap.wrapId)}
                  >
                    {busyWrap === wrap.wrapId ? lockCopy.removing : lockCopy.remove}
                  </Button>
                </div>
              ))}
            </div>
            <TotpGate status={status} value={totpCode} onChange={setTotpCode} />
            <div className={styles.methodList}>
              <Button size="detail" onClick={() => setMode("password")}>
                {lockCopy.addPassword}
              </Button>
              <Button size="detail" onClick={() => setMode("passkey")}>
                {lockCopy.addPasskey}
              </Button>
              <Button size="detail" onClick={() => setMode("recovery")}>
                {lockCopy.replaceRecovery}
              </Button>
              <Button size="detail" onClick={() => setMode("contact")}>
                {lockCopy.replaceContact}
              </Button>
            </div>
            <StatusMessage message={message} />
            <div className={styles.dialogActions}>
              <Button variant="primary" size="dialog" onClick={onClose}>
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
export function TenantLockHome({
  enabled,
  email,
  onSignedOut,
  notices = [],
  onNoticeDismissed = () => {},
}: {
  enabled: boolean;
  email: string | null;
  onSignedOut: () => void;
  notices?: LockNotice[];
  onNoticeDismissed?: (noticeId: string) => void;
}) {
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [dialog, setDialog] = useState<"setup" | "unlock" | "manage" | null>(null);
  const [manageAfterUnlock, setManageAfterUnlock] = useState(false);
  const [unlocked, setUnlocked] = useState<{ root: Uint8Array; version: number } | null>(null);

  const refresh = useCallback(async (): Promise<LockStatus | null> => {
    try {
      const status = await readLockStatus();
      setRead({ state: "ready", status });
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
      setRead((current) => (current.state === "ready" ? current : { state: "failed" }));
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
  }, [enabled, refresh]);

  if (!enabled || read.state === "off") return null;
  const status = read.state === "ready" ? read.status : null;

  const openManage = () => {
    if (unlocked) setDialog("manage");
    else {
      setManageAfterUnlock(true);
      setDialog("unlock");
    }
  };

  const section = (
    <Section title={lockCopy.sectionTitle}>
      <TenantLockNoticeRows notices={notices} onDismissed={onNoticeDismissed} />
      {read.state === "loading" ? null : read.state === "failed" || !status ? (
        <div className={styles.row}>
          <div className={styles.text}>
            <span className={styles.body}>{lockCopy.readFailed}</span>
          </div>
          <Button size="detail" onClick={() => void refresh()}>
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
                <Button size="detail" variant="primary" onClick={() => setDialog("unlock")}>
                  {lockCopy.unlock}
                </Button>
              ) : null}
              <Button size="detail" onClick={openManage}>
                {lockCopy.manage}
              </Button>
            </div>
          </div>
        </>
      ) : (
        <div className={styles.row}>
          <div className={styles.text}>
            <span className={styles.title}>{lockCopy.offTitle}</span>
            <span className={styles.body}>{lockCopy.offBody}</span>
          </div>
          <Button size="detail" variant="primary" onClick={() => setDialog("setup")}>
            {status.ceremonyKeyRegistered ? lockCopy.continueSetup : lockCopy.start}
          </Button>
        </div>
      )}
    </Section>
  );

  return (
    <>
      {section}
      {dialog === "setup" && status ? (
        <SetupDialog
          status={status}
          email={email}
          onDone={async () => {
            await refresh();
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "unlock" && status ? (
        <UnlockDialog
          status={status}
          onUnlocked={(root, version) => {
            setUnlocked({ root, version });
            setDialog(manageAfterUnlock ? "manage" : null);
            setManageAfterUnlock(false);
          }}
          onClose={() => {
            setDialog(null);
            setManageAfterUnlock(false);
          }}
        />
      ) : null}
      {dialog === "manage" && status && unlocked ? (
        <ManageDialog
          status={status}
          root={unlocked.root}
          version={unlocked.version}
          email={email}
          onChanged={async () => {
            await refresh();
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
