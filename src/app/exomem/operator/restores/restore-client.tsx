"use client";

import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { TextField } from "@/components/exomem/TextField";
import {
  cloudRestoreIntent,
  cloudRestorePreview,
  type CloudRestoreIntent,
} from "@/lib/exomem/cloud-restore-contract";
import home from "../../home/home.module.css";
import { OperatorHeader } from "../operator-header";
import { OperatorRequestError, operatorRequest } from "../operator-request";
import styles from "../operator.module.css";

const endpoint = "/api/exomem/admin/cloud-restores";
const maxPreviewBytes = 4_096;

function RestoreDetails({ intent }: { intent: CloudRestoreIntent }) {
  const { source, destination } = intent;
  const details = [
    ["Request ID", intent.id],
    ["Backup store", `${source.endpoint}/${source.bucket}`],
    ["Repository generation", source.generation],
    ["Snapshot", source.snapshot_id],
    ["Target cell", intent.cell_id],
    ["Tenant", intent.tenant_id],
    ["Namespace UID", destination.namespace_uid],
    ["Volume claim UID", destination.claim_uid],
    ["Volume UID", destination.volume_uid],
    ["Storage driver", destination.csi_driver],
    ["Volume handle", destination.csi_volume_handle],
  ];
  return (
    <dl className={home.panel}>
      {details.map(([label, value]) => (
        <div className={home.row} key={label}>
          <dt className={home.rowTitle}>{label}</dt>
          <dd className={styles.figure}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function RestoreClient() {
  const activeBearer = useRef<string | null>(null);
  const [bearer, setBearer] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [intent, setIntent] = useState<CloudRestoreIntent | null>(null);
  const [issuedRequestId, setIssuedRequestId] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const permissionIssued = intent !== null && intent.id === issuedRequestId;

  function lock() {
    activeBearer.current = null;
    setBearer("");
    setFile(null);
    setIntent(null);
    setIssuedRequestId(null);
    setMessage("");
  }

  async function send(body: object, token: string) {
    setWorking(true);
    setMessage("");
    try {
      const response = await operatorRequest(endpoint, token, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const updated = cloudRestoreIntent.parse(response.restore);
      activeBearer.current = token;
      setIntent(updated);
      setBearer("");
      setFile(null);
    } catch (error) {
      if (error instanceof OperatorRequestError && error.status === 401) {
        lock();
        setMessage("Enter a valid admin bearer.");
      } else if (
        error instanceof OperatorRequestError &&
        error.code === "RESTORE_REQUEST_UNAVAILABLE"
      ) {
        lock();
        setMessage("Read the backup and destination again, then load a new preview.");
      } else if (
        error instanceof OperatorRequestError &&
        error.code === "RESTORE_REQUEST_PENDING"
      ) {
        setMessage("A restore request is already active for this cell.");
      } else if (
        error instanceof OperatorRequestError &&
        error.code === "RESTORE_PERMISSION_ISSUED"
      ) {
        setIssuedRequestId(intent?.id ?? null);
      } else {
        setMessage("The restore request could not be saved. Try again.");
      }
    } finally {
      setWorking(false);
    }
  }

  async function showPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || working || !bearer.trim()) return;
    setWorking(true);
    try {
      if (file.size > maxPreviewBytes) throw new Error("Restore preview is too large");
      const preview = cloudRestorePreview.parse(JSON.parse(await file.text()));
      await send(preview, bearer.trim());
    } catch {
      setMessage("Choose the JSON preview from the restore tool.");
    } finally {
      setWorking(false);
    }
  }

  function confirm() {
    const token = activeBearer.current;
    if (token && intent && !intent.confirmed_at && !working) {
      void send({ action: "confirm", id: intent.id }, token);
    }
  }

  function cancel() {
    const token = activeBearer.current;
    if (token && intent?.execution === "awaiting_verification" && !permissionIssued && !working) {
      void send({ action: "cancel", id: intent.id }, token);
    }
  }

  return (
    <>
      <OperatorHeader current="restores" onLock={intent && !working ? lock : undefined} />
      <section className={`${home.column} ${styles.column}`} aria-labelledby="restores-title">
        <h1 className={home.headline} id="restores-title">
          Restore a cell
        </h1>
        {intent ? (
          <>
            <RestoreDetails intent={intent} />
            {intent.execution === "cancelled" ? (
              <p role="status">Restore request cancelled.</p>
            ) : intent.execution === "expired" ? (
              <p role="status">This request has expired. Lock the page and load a new preview.</p>
            ) : permissionIssued ? (
              <p role="status">The platform has issued write permission for this restore.</p>
            ) : intent.confirmed_at ? (
              <p role="status">
                Request confirmed. The platform still needs to verify the mounted storage.
              </p>
            ) : (
              <div>
                <p className={home.rowBody}>
                  A restore replaces the cell&apos;s contents with the selected snapshot.
                </p>
                <p className={home.rowBody}>
                  Confirm before {new Date(intent.preview_expires_at).toLocaleTimeString()}.
                </p>
                <Button
                  type="button"
                  variant="primary"
                  size="page"
                  working={working}
                  onClick={confirm}
                >
                  Confirm restore request
                </Button>
              </div>
            )}
            {intent.execution === "awaiting_verification" && !permissionIssued && (
              <Button type="button" size="page" working={working} onClick={cancel}>
                Cancel restore request
              </Button>
            )}
          </>
        ) : (
          <form className={styles.form} onSubmit={showPreview}>
            <TextField
              label="Admin bearer"
              type="password"
              value={bearer}
              onChange={(event) => setBearer(event.currentTarget.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <label>
              <span className={styles.legend}>Restore preview file</span>
              <input
                type="file"
                accept=".json,application/json"
                onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)}
              />
            </label>
            <div>
              <Button
                type="submit"
                variant="primary"
                size="page"
                disabled={!bearer.trim() || !file}
                working={working}
              >
                Show restore details
              </Button>
            </div>
          </form>
        )}
        {message && (
          <p className={home.billingStatus} role="alert">
            {message}
          </p>
        )}
      </section>
    </>
  );
}
