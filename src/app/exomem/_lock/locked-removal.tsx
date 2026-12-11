"use client";

import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/exomem/Modal";
import type { CeremonyProof } from "@/lib/exomem/ceremony-protocol";
import { signChosenCeremonyProof } from "./ceremony";
import { lockCopy } from "./copy";
import { useHeldRoot, type HeldRoot } from "./held-root";
import { readLockStatus, type LockStatus } from "./lock-api";
import { ceremonySeed } from "./lock-format";
import { UnlockDialog } from "./lock-flow";
import styles from "./lock.module.css";

/** The sign-in factor removals that need the cell's proof while the lock is on. */
export type RemovalCeremony =
  | { operation: "revokePasskey"; arguments: { credentialId: string } }
  | { operation: "removeApp"; arguments: Record<string, never> };

function signRemoval(ceremony: RemovalCeremony, status: LockStatus, key: HeldRoot) {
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
 * The unlock in front of a factor removal under the lock. A tab that already holds the cell's
 * root signs at once; otherwise the owner unlocks, and the tab keeps the root for the rest of Home.
 * `onStopped` reports a cancelled unlock or a failure; nothing was sent then.
 */
export function LockedRemovalGate({
  ceremony,
  title,
  onSigned,
  onStopped,
}: {
  ceremony: RemovalCeremony;
  title: string;
  onSigned: (proof: CeremonyProof) => void;
  onStopped: (cause: "cancelled" | "failed", error?: unknown) => void;
}) {
  const [held, hold] = useHeldRoot();
  const [status, setStatus] = useState<LockStatus | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      try {
        const read = await readLockStatus();
        if (held && held.cellId === read.cellId) onSigned(await signRemoval(ceremony, read, held));
        else setStatus(read);
      } catch (error) {
        onStopped("failed", error);
      }
    })();
    // One read and at most one signature per gate; the parent mounts a new gate to try again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!status) {
    return (
      <Modal open title={title} onClose={() => onStopped("cancelled")} width={420} placement="top">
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
      onUnlocked={(root, version) => {
        const key = { cellId: status.cellId, root, version };
        hold(key);
        signRemoval(ceremony, status, key).then(onSigned, (error: unknown) =>
          onStopped("failed", error)
        );
      }}
      onClose={() => onStopped("cancelled")}
    />
  );
}
