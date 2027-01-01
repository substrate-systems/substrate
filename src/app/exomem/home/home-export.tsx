"use client";

import dynamic from "next/dynamic";
import { useRef, useState } from "react";
import { CLOUD_ENCRYPTED_EXPORT_FORMAT } from "@/lib/exomem/cloud-export-contract";
import {
  browserSupportsEncryptedExports,
  chooseBrowserExportDirectory,
  createBrowserExportRecipient,
  readBrowserExportIdentity,
  saveBrowserExport,
} from "@/lib/exomem-hosted/cloud-export-browser";
import {
  ExportAccountChangedError,
  type ExportProtection,
  NOT_RELEASED,
  requestExportLink,
  SignedOutError,
  startExport,
} from "./home-api";
import { ReplaceExportDialog } from "./home-dialogs";
import type { useHomeReads } from "./home-reads";
import { exportPredecessor, exportRefusalText, exportView } from "./home-view";
import { lostReply } from "../_lock/lock-request";
import { lockCopy } from "../_lock/copy";
import { readLockedCell, type LockStatus } from "../_lock/lock-api";
import type { LockedCellProof, LockedCellRefusal } from "../_lock/locked-cell";

const LockedCellGate = dynamic(() =>
  import("../_lock/locked-cell").then((module) => module.LockedCellGate)
);

/** A pending download link is asked for again this many times, this far apart. */
const LINK_ATTEMPTS = 3;
const LINK_RETRY_MS = 2_000;
const ENCRYPTED_EXPORT_BROWSER =
  "Use a browser that can save to a file, or request an encrypted export with the Evermatter CLI.";
const EXPORT_ACCOUNT_CHANGED = "The signed-in account changed. Reload Home before exporting.";

export function useHomeExport(
  {
    account,
    accountSnapshot,
    status,
    setStatus,
    refreshStatus,
    clock,
    isCurrent,
  }: ReturnType<typeof useHomeReads>,
  goToSignIn: () => void,
  onLockStale: () => void
) {
  const exportAccount = account?.kind === "owner" ? account.supportReference : null;
  const exportState = status?.exportSummary === NOT_RELEASED ? null : status?.exportSummary;
  const encryptedExportOffered = exportState?.new_export_format === CLOUD_ENCRYPTED_EXPORT_FORMAT;
  const encryptedExportId =
    exportState?.format === CLOUD_ENCRYPTED_EXPORT_FORMAT &&
    exportState.state !== "none" &&
    exportState.state !== "expired"
      ? exportState.export_id
      : null;
  const exportDecision = exportPredecessor(exportState);
  const [exportBusy, setExportBusy] = useState(false);
  const [replaceExport, setReplaceExport] = useState<{ id: string; csrf: string } | null>(null);
  const pendingProtectedExport = useRef<{
    account: string;
    id: string;
    protection: ExportProtection;
  } | null>(null);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  // An export of a locked cell, waiting on the unlock gate with the id and recipient it signs.
  const [lockedExport, setLockedExport] = useState<{
    status: LockStatus;
    exportId: string;
    protection: ExportProtection;
    ownerCsrf: string;
  } | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  function askToReplaceExport(id: string) {
    setReplaceExport({ id, csrf: accountSnapshot?.csrfToken ?? "" });
  }

  async function onExport(predecessor?: string, confirmedCsrf?: string) {
    if (!isCurrent()) return;
    const ownerCsrf = confirmedCsrf ?? accountSnapshot?.csrfToken ?? "";
    if (predecessor && !encryptedExportOffered) {
      void refreshStatus();
      return;
    }
    if (!predecessor) {
      // An expired export is already gone: the click names it as predecessor.
      if (exportDecision.kind === "supersede") predecessor = exportDecision.id;
      else if (encryptedExportOffered && exportDecision.kind === "ask") {
        askToReplaceExport(exportDecision.id);
        return;
      }
    }
    setExportBusy(true);
    setExportMessage(null);
    try {
      let exportId = crypto.randomUUID();
      let protection: ExportProtection | undefined;
      if (encryptedExportOffered) {
        if (!exportAccount || !browserSupportsEncryptedExports()) {
          setExportMessage(ENCRYPTED_EXPORT_BROWSER);
          return;
        }
        const pending = pendingProtectedExport.current;
        if (
          pending?.account === exportAccount &&
          pending.protection.supersedes_export_id === predecessor
        ) {
          exportId = pending.id;
          protection = pending.protection;
        } else {
          protection = {
            recipient: await createBrowserExportRecipient(exportAccount, exportId),
            ...(predecessor ? { supersedes_export_id: predecessor } : {}),
          };
          if (!isCurrent()) return;
          pendingProtectedExport.current = { account: exportAccount, id: exportId, protection };
        }
      }
      if (protection && status?.tenantLock) {
        const lock = await readLockedCell();
        if (!isCurrent()) return;
        if (lock.kind === "unknown") {
          if (lock.signedOut) void goToSignIn();
          else {
            setExportMessage(lockCopy.lockUnreadable);
            // The lock section rereads too, so it marks what it shows as not current.
            onLockStale();
          }
          return;
        }
        if (lock.kind === "locked") {
          setLockedExport({ status: lock.status, exportId, protection, ownerCsrf });
          return;
        }
      }
      const result = await startExport(exportId, protection, protection ? ownerCsrf : undefined);
      if (!isCurrent()) return;
      pendingProtectedExport.current = null;
      if (result.kind === "started") {
        setStatus((current) => (current ? { ...current, exportSummary: result.summary } : current));
      } else {
        setExportMessage(exportRefusalText(result.code, result.retryAfterMs, { now: Date.now() }));
        if (result.code === "EXPORT_IN_PROGRESS" || result.code === "EXPORT_CONFLICT") {
          void refreshStatus();
        }
      }
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else if (error instanceof ExportAccountChangedError) setExportMessage(EXPORT_ACCOUNT_CHANGED);
      else if (lostReply(error) && isCurrent()) {
        setExportMessage(lockCopy.lostReply);
        void refreshStatus();
      } else setExportMessage(exportRefusalText("FAILED", null, { now: Date.now() }));
    } finally {
      if (isCurrent()) setExportBusy(false);
    }
  }

  async function runLockedExport(lock: LockedCellProof): Promise<LockedCellRefusal> {
    if (!lockedExport || !isCurrent()) return null;
    const { exportId, protection, ownerCsrf } = lockedExport;
    try {
      const result = await startExport(exportId, protection, ownerCsrf, lock ?? undefined);
      if (!isCurrent()) return null;
      if (result.kind === "started") {
        pendingProtectedExport.current = null;
        setStatus((current) => (current ? { ...current, exportSummary: result.summary } : current));
        closeLockedExport();
        return null;
      }
      const text = exportRefusalText(result.code, result.retryAfterMs, { now: Date.now() });
      // An export already running or replaced answers with no text: Home's status shows it.
      if (text === null) {
        void refreshStatus();
        closeLockedExport();
        return null;
      }
      return { code: result.code, text };
    } catch (error) {
      if (error instanceof SignedOutError) void goToSignIn();
      if (error instanceof ExportAccountChangedError)
        return { code: null, text: EXPORT_ACCOUNT_CHANGED };
      if (lostReply(error) && isCurrent()) {
        void refreshStatus();
        return { code: null, text: lockCopy.lostReply };
      }
      return { code: null, text: lockCopy.failed };
    }
  }

  function closeLockedExport() {
    setLockedExport(null);
    onLockStale();
  }

  async function onDownload(exportId: string) {
    if (!isCurrent()) return;
    const ownerCsrf = accountSnapshot?.csrfToken ?? "";
    setDownloadBusy(true);
    setExportMessage(null);
    try {
      let save: { directory: FileSystemDirectoryHandle; identity: string } | null = null;
      if (encryptedExportId === exportId) {
        if (!exportAccount || !browserSupportsEncryptedExports()) {
          setExportMessage(ENCRYPTED_EXPORT_BROWSER);
          return;
        }
        const identity = await readBrowserExportIdentity(exportAccount, exportId);
        if (!isCurrent()) return;
        if (!identity) {
          setExportMessage(
            "Open the browser that requested this export, or start a new export here."
          );
          return;
        }
        const directory = await chooseBrowserExportDirectory();
        if (!directory) return;
        save = { directory, identity };
      }
      for (let attempt = 1; attempt <= LINK_ATTEMPTS; attempt += 1) {
        if (!isCurrent()) return;
        const link = await requestExportLink(exportId, save !== null, save ? ownerCsrf : undefined);
        if (!isCurrent()) return;
        if (link.kind === "encrypted" && save) {
          await saveBrowserExport(save.directory, save.identity, link.link);
          return;
        }
        if (link.kind === "link") {
          // The link is an attachment that lasts minutes; it is used now and never kept.
          window.location.assign(link.url);
          return;
        }
        if (link.kind === "refused") {
          // Expired or not ready: the status poll shows which.
          void refreshStatus();
          if (link.code !== "EXPORT_EXPIRED" && link.code !== "EXPORT_NOT_READY") {
            setExportMessage("The download didn’t start. Try again in a minute.");
          }
          return;
        }
        if (attempt < LINK_ATTEMPTS) {
          await new Promise((resolve) => window.setTimeout(resolve, LINK_RETRY_MS));
        }
      }
      setExportMessage("The download link isn’t ready yet. Try again in a minute.");
    } catch (error) {
      if (error instanceof SignedOutError) goToSignIn();
      else if (error instanceof ExportAccountChangedError) setExportMessage(EXPORT_ACCOUNT_CHANGED);
      else if (encryptedExportId === exportId)
        setExportMessage("The ZIP wasn’t saved. Try downloading it again.");
      else setExportMessage("The download didn’t start. Try again in a minute.");
    } finally {
      if (isCurrent()) setDownloadBusy(false);
    }
  }

  const dialogs = (
    <>
      <ReplaceExportDialog
        open={replaceExport !== null}
        onReplace={() => {
          if (replaceExport) void onExport(replaceExport.id, replaceExport.csrf);
          setReplaceExport(null);
        }}
        onClose={() => setReplaceExport(null)}
      />
      {lockedExport ? (
        <LockedCellGate
          status={lockedExport.status}
          operation="exportLockedCell"
          arguments={{
            exportId: lockedExport.exportId,
            recipient: lockedExport.protection.recipient,
            supersedesExportId: lockedExport.protection.supersedes_export_id ?? null,
          }}
          email={account?.kind === "owner" ? account.email : null}
          run={runLockedExport}
          onClose={closeLockedExport}
          onSignedOut={() => void goToSignIn()}
        />
      ) : null}
    </>
  );

  return {
    dialogs,
    controls: {
      exportRow: exportState ? exportView(exportState, clock) : null,
      exportBusy,
      exportMessage,
      downloadBusy,
      onExport: () => void onExport(),
      onDownload: (exportId: string) => void onDownload(exportId),
      onReplaceExport:
        encryptedExportOffered && exportDecision.kind === "ask" && !exportBusy
          ? () => askToReplaceExport(exportDecision.id)
          : undefined,
    },
  };
}
