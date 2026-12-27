"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import type { CeremonyArguments, CeremonyProof } from "@/lib/exomem/ceremony-protocol";
import { ProofDialog } from "../_factors/factor-flow";
import { dayMonthTime } from "../home/home-format";
import { signChosenCeremonyProof } from "./ceremony";
import { lockCopy, refusalCopy } from "./copy";
import type { HomeWaitOperation, LockAppCodes, LockStatus } from "./lock-api";
import { ceremonySeed } from "./lock-format";
import {
  LostDialog,
  StatusMessage,
  TotpGate,
  UnlockDialog,
  useAppCodes,
  WaitFacts,
} from "./lock-flow";
import { useLockGate } from "./use-lock-gate";
import styles from "./lock.module.css";

type GatedOperation = "exportLockedCell" | "deleteLockedCell";

// The request each gated operation uses, as the server pairs them when it authorises the call.
const WAIT_FOR = {
  exportLockedCell: "export",
  deleteLockedCell: "delete",
} as const satisfies Record<GatedOperation, HomeWaitOperation>;

/** What a locked cell's export or deletion sends: an unlock ceremony's proof and app codes, or
 * null to use a request that has finished waiting. */
export type LockedCellProof = ({ proof: CeremonyProof } & LockAppCodes) | null;

/** A gated call's outcome: null when it ran, or the refusal's code and the caller's own text. */
export type LockedCellRefusal = { code: string | null; text: string } | null;

/**
 * The gate in front of a locked cell's export or deletion. The owner unlocks and the browser signs
 * the operation, or an owner without a secret uses a request that has waited, or starts one.
 */
export function LockedCellGate<O extends GatedOperation>({
  status,
  operation,
  arguments: args,
  email,
  run,
  onClose,
  onSignedOut,
}: {
  status: LockStatus;
  operation: O;
  arguments: CeremonyArguments[O];
  email: string | null;
  run: (lock: LockedCellProof) => Promise<LockedCellRefusal>;
  onClose: () => void;
  onSignedOut: () => void;
}) {
  const request = WAIT_FOR[operation];
  const gate = useLockGate(onClose);
  const [step, setStep] = useState<"unlock" | "confirm" | "lost">("unlock");
  const [opened, setOpened] = useState<{ root: Uint8Array; version: number } | null>(null);
  const [wait, setWait] = useState(status.wait);
  const appCodes = useAppCodes(status);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [proofNeed, setProofNeed] = useState<"factor_check" | "mailbox" | null>(null);
  const usable = wait?.state === "matured" && wait.operation === request ? wait : null;

  async function send(key: typeof opened) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      let lock: LockedCellProof = null;
      if (key) {
        // Signed just before sending: the proof expires minutes after its issue time.
        const proof = await signChosenCeremonyProof({
          operation,
          arguments: args,
          cellId: status.cellId,
          sessionId: status.sessionId,
          clock: status,
          ceremonySeed: ceremonySeed(key.root, status.cellId, key.version),
        });
        lock = status.totpRequired ? { proof, ...appCodes.sent() } : { proof };
      }
      const refusal = await gate.send(() => run(lock));
      if (!refusal) return;
      appCodes.refused(refusal.code);
      // Using a request asks again for the checks that started it; an unlock proof asks for none.
      if (!lock && refusal.code === "FACTOR_CHECK_REQUIRED") setProofNeed("factor_check");
      else if (!lock && refusal.code === "EMAIL_CHECK_REQUIRED") setProofNeed("mailbox");
      else if (lock && refusal.code === "FACTOR_REFUSED") setMessage(lockCopy.appCodeRefused);
      else setMessage(refusalCopy(refusal.code) ?? refusal.text);
    } catch {
      setMessage(lockCopy.failed);
    } finally {
      setBusy(false);
    }
  }

  if (gate.sent && step === "unlock") {
    return (
      <Modal
        open
        title={lockCopy.gateTitle[request]}
        onClose={gate.close}
        width={420}
        placement="top"
      >
        <p className={styles.status} role="status">
          {lockCopy.working}
        </p>
      </Modal>
    );
  }

  if (proofNeed) {
    return (
      <ProofDialog
        need={proofNeed}
        email={email}
        onProved={() => {
          setProofNeed(null);
          void send(null);
        }}
        onClose={() => setProofNeed(null)}
        onSignedOut={onSignedOut}
      />
    );
  }

  if (step === "lost") {
    return (
      <LostDialog
        status={status}
        operation={request}
        email={email}
        onStarted={setWait}
        onClose={gate.close}
        onSignedOut={onSignedOut}
      />
    );
  }

  if (step === "confirm" && opened) {
    return (
      <Modal
        open
        title={lockCopy.gateTitle[request]}
        onClose={gate.close}
        width={420}
        placement="top"
      >
        <form
          className={styles.dialogBody}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void send(opened);
          }}
        >
          <TotpGate status={status} codes={appCodes} required />
          <StatusMessage message={message} />
          <div className={styles.dialogActions}>
            <Button variant="primary" size="dialog" type="submit" working={busy}>
              {busy ? lockCopy.working : lockCopy.gateAction[request]}
            </Button>
            <Button variant="ghost" size="dialog" onClick={gate.close} disabled={gate.sent}>
              {lockCopy.cancel}
            </Button>
          </div>
        </form>
      </Modal>
    );
  }

  return (
    <UnlockDialog
      status={{ ...status, wait }}
      title={lockCopy.gateTitle[request]}
      onWaitRead={(current) => setWait(current.wait)}
      onUnlocked={(root, version, waitCancel) => {
        // Either way no request is live any more: it was cancelled, or it ran or ended first.
        if (waitCancel === "cancelled" || waitCancel === "nothingLive") setWait(null);
        // The unlock passed the app's check, which lifts a locked app's lock: one code from here.
        appCodes.passed();
        setOpened({ root, version });
        setStep("confirm");
        // Without an app code to ask for, the unlock was the confirmation: send at once.
        if (!status.totpRequired) void send({ root, version });
      }}
      onLost={wait ? undefined : () => setStep("lost")}
      onClose={gate.close}
    >
      {(unlocking) => (
        <>
          {usable ? (
            !unlocking && (
              <button
                type="button"
                className={styles.choice}
                disabled={busy}
                onClick={() => void send(null)}
              >
                <span className={styles.choiceName}>{lockCopy.useWaited}</span>
                <span className={styles.choiceDetail}>
                  {lockCopy.waitedCloses(dayMonthTime(usable.closesAt))}
                </span>
              </button>
            )
          ) : wait ? (
            <WaitFacts wait={wait} />
          ) : null}
          {usable ? <StatusMessage message={message} /> : null}
        </>
      )}
    </UnlockDialog>
  );
}
