"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import type { CeremonyArguments, CeremonyProof } from "@/lib/exomem/ceremony-protocol";
import { signChosenCeremonyProof } from "./ceremony";
import { lockCopy, refusalCopy } from "./copy";
import { useHeldRoot, type HeldRoot } from "./held-root";
import { readLockStatus, type LockAppCodes, type LockStatus } from "./lock-api";
import { ceremonySeed } from "./lock-format";
import { errorCode, StatusMessage, TotpGate, UnlockDialog, useAppCodes } from "./lock-flow";
import { useLockGate } from "./use-lock-gate";
import styles from "./lock.module.css";

/** The sign-in factor changes that need the cell's proof while the lock is on. */
export type FactorCeremony = {
  [O in "revokePasskey" | "removeApp" | "addApp"]: {
    operation: O;
    arguments: CeremonyArguments[O];
  };
}["revokePasskey" | "removeApp" | "addApp"];

/** What a factor change sends under the lock: the cell's proof, and the app's codes when enrolled. */
export type LockedFactorProof = { proof: CeremonyProof } & LockAppCodes;

function signFactorCeremony(ceremony: FactorCeremony, status: LockStatus, key: HeldRoot) {
  // Signed on the server's clock from the status just read: the proof lives minutes.
  return signChosenCeremonyProof({
    ...ceremony,
    cellId: status.cellId,
    sessionId: status.sessionId,
    clock: status,
    ceremonySeed: ceremonySeed(key.root, status.cellId, key.version),
  });
}

/**
 * The cell's proof for a change, signed with the root this tab already holds; null when the tab
 * holds none for the account's cell. The confirm of an app added under the lock uses it: the
 * flow unlocked before the enrolment existed, and the proof binds the enrolment's id.
 */
export async function signWithHeldRoot(
  ceremony: FactorCeremony,
  held: HeldRoot | null,
  signal: AbortSignal
): Promise<CeremonyProof | null> {
  const status = await readLockStatus();
  signal.throwIfAborted();
  if (!held || held.cellId !== status.cellId) return null;
  return signFactorCeremony(ceremony, status, held);
}

/**
 * An app code refusal, which the gate answers in place: the owner types the code again. A closed
 * set of the server's own error codes for the app check and its budget.
 */
function appRefusal(code: string | null): boolean {
  return (
    code === "FACTOR_REFUSED" || code === "AUTHENTICATOR_PAIR_REQUIRED" || code === "RATE_LIMITED"
  );
}

/**
 * The unlock in front of a factor change under the lock. A tab that already holds the cell's root
 * skips the unlock; otherwise the owner unlocks, and the tab keeps the root for the rest of Home.
 * With no `ceremony` the gate only unlocks: `onHeld` reports the held root. With one, an enrolled
 * app asks for its code before `run` sends, the proof signed fresh on each send; an app code
 * refusal keeps the gate open, and any other refusal reaches `onStopped` with the lock's own words
 * for it when it has them.
 */
export function LockedFactorGate({
  ceremony,
  title,
  action,
  run,
  holds,
  onHeld,
  onStopped,
}: {
  ceremony: FactorCeremony | null;
  title: string;
  /** The confirm step's button, for a change whose app code the owner types. */
  action?: string;
  run?: (lock: LockedFactorProof) => Promise<void>;
  /** The flow around it still needs a code that was shown once: see `holds` of Modal. */
  holds?: boolean;
  onHeld?: () => void;
  onStopped: (cause: "cancelled" | "failed", error?: unknown, text?: string | null) => void;
}) {
  const [held, hold] = useHeldRoot();
  const [status, setStatus] = useState<LockStatus | null>(null);
  const [opened, setOpened] = useState<HeldRoot | null>(null);
  // The unlock passed the app's check here, which lifts a locked app's lock.
  const [unlockedHere, setUnlockedHere] = useState(false);
  const started = useRef(false);
  const gate = useLockGate(() => onStopped("cancelled"));

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      try {
        const read = await readLockStatus();
        if (!gate.active()) return;
        setStatus(read);
        if (held && held.cellId === read.cellId) opening(read, held);
      } catch (error) {
        if (gate.active()) onStopped("failed", error);
      }
    })();
    // One status read per gate; the parent mounts a new gate to try again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function opening(read: LockStatus, key: HeldRoot) {
    setOpened(key);
    if (!ceremony) {
      hold(key);
      return onHeld?.();
    }
    // Without an app code to ask for, the unlock was the confirmation: send at once.
    if (!read.totpRequired) void send(read, key, {});
  }

  async function send(
    read: LockStatus,
    key: HeldRoot,
    codes: LockAppCodes
  ): Promise<string | null> {
    if (!ceremony || !run) return null;
    try {
      const proof = await signFactorCeremony(ceremony, read, key);
      await gate.send(() => {
        // Until the removal is sent, cancelling must discard a key unlocked just for it.
        hold(key);
        return run(read.totpRequired ? { proof, ...codes } : { proof });
      });
      return null;
    } catch (error) {
      if (!gate.active()) return null;
      if (read.totpRequired && appRefusal(errorCode(error))) return errorCode(error);
      onStopped("failed", error, refusalCopy(errorCode(error)));
      return null;
    }
  }

  if (opened && ceremony && status?.totpRequired) {
    return (
      <AppCodeStep
        status={unlockedHere ? { ...status, totpLocked: false } : status}
        title={title}
        action={action ?? lockCopy.continue}
        sent={gate.sent}
        send={(codes) => send(status, opened, codes)}
        onClose={gate.close}
      />
    );
  }
  if (!status || opened) {
    return (
      <Modal open title={title} onClose={gate.close} placement="side" holds={holds}>
        <div className={styles.dialogBody}>
          <p className={styles.status} role="status">
            {lockCopy.working}
          </p>
        </div>
      </Modal>
    );
  }
  return (
    <UnlockDialog
      status={status}
      title={title}
      holds={holds}
      onWaitRead={setStatus}
      onUnlocked={(root, version) => {
        const key = { cellId: status.cellId, root, version };
        setUnlockedHere(true);
        opening(status, key);
      }}
      onClose={gate.close}
    />
  );
}

/**
 * The app's code for the change itself: a code the unlock did not spend, and the next one too
 * while the app is locked. A refusal keeps the step open and says what to type now.
 */
function AppCodeStep({
  status,
  title,
  action,
  send,
  sent,
  onClose,
}: {
  status: LockStatus;
  title: string;
  action: string;
  sent: boolean;
  send: (codes: LockAppCodes) => Promise<string | null>;
  onClose: () => void;
}) {
  const appCodes = useAppCodes(status);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const refused = await send(appCodes.sent());
    setBusy(false);
    if (!refused) return;
    appCodes.refused(refused);
    setMessage(refused === "FACTOR_REFUSED" ? lockCopy.appCodeRefused : refusalCopy(refused));
  }

  return (
    <Modal open title={title} onClose={onClose} placement="side">
      <form className={styles.dialogBody} onSubmit={(event) => void submit(event)}>
        <TotpGate status={status} codes={appCodes} required />
        <StatusMessage message={message} />
        <div className={styles.dialogActions}>
          <Button variant="primary" size="dialog" type="submit" working={busy}>
            {busy ? lockCopy.working : action}
          </Button>
          <Button variant="ghost" size="dialog" onClick={onClose} disabled={sent}>
            {lockCopy.cancel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
