"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/exomem/Button";
import { Collapse } from "@/components/exomem/Transitions";
import { productHref } from "@/lib/exomem/product-href";
import { HOME_YOUR_DATA_ANCHOR } from "@/lib/exomem/home-anchors";
import type { ExportView, PlanView, StorageFigureView, StorageView } from "./home-view";
import { Section } from "./home-chrome";
import { HomeLink } from "./home-frame";
import { Row, RowButton, RowLink } from "./home-rows";
import styles from "./home.module.css";

export function StorageBar({ fraction }: { fraction: number }) {
  return (
    <span
      className={styles.bar}
      role="img"
      aria-label={`${Math.floor(Math.min(1, fraction) * 100)}% used`}
    >
      <span style={{ width: `${Math.min(100, fraction * 100).toFixed(1)}%` }} />
    </span>
  );
}

// One figure of the disk with its bar. A figure the cell could not read says so.
function StorageRow({
  title,
  figure,
  measured,
}: {
  title: string;
  figure: StorageFigureView;
  measured?: string;
}) {
  return (
    <Row
      title={title}
      meta={measured}
      value={
        figure.state === "known" ? (
          <>
            <StorageBar fraction={figure.fraction} />
            {figure.line}
          </>
        ) : (
          "unknown"
        )
      }
    />
  );
}

export function PlanAndStorage({
  plan,
  storage,
  onBilling,
  billingBusy,
  billingMessage,
  onStorage,
}: {
  plan: PlanView;
  storage: StorageView;
  onBilling: (kind: "portal" | "checkout") => void;
  billingBusy: boolean;
  billingMessage: string | null;
  onStorage?: () => void;
}) {
  const { action } = plan;
  return (
    <Section title="Plan and storage">
      {action ? (
        <RowButton
          title={plan.name}
          meta={plan.meta}
          value={action.label}
          aria-busy={billingBusy || undefined}
          aria-disabled={billingBusy || undefined}
          onClick={() => {
            if (!billingBusy) onBilling(action.kind);
          }}
        />
      ) : (
        <Row title={plan.name} meta={plan.meta} />
      )}
      <Collapse open={Boolean(action && billingMessage)}>
        <div className={styles.billingStatus} role="alert">
          {billingMessage}
        </div>
      </Collapse>
      {storage.state === "split" ? (
        <>
          <StorageRow title="Notes" figure={storage.vault} measured={storage.measured} />
          <StorageRow title="Media" figure={storage.media} />
        </>
      ) : storage.state === "known" ? (
        <StorageRow title="Storage" figure={storage} measured={storage.measured} />
      ) : (
        <Row
          title="Storage"
          value={storage.state === "unread" ? "can’t be read right now" : "not measured yet"}
        />
      )}
      {/* It buys volume, which on a split disk only the notes' figure is measured against. */}
      {onStorage && <RowButton title="Add storage" aria-haspopup="dialog" onClick={onStorage} />}
      {plan.note && <p className={styles.panelNote}>{plan.note}</p>}
    </Section>
  );
}

export function YourData({
  importControl,
  exportRow,
  exportBusy,
  exportMessage,
  downloadBusy,
  onExport,
  onDownload,
  onReplaceExport,
  accessLogOffered,
  deletion,
  onDelete,
}: {
  importControl?: ReactNode;
  /** Null while export is not released: the row is left out, not shown dead. */
  exportRow: ExportView | null;
  exportBusy: boolean;
  exportMessage: string | null;
  downloadBusy: boolean;
  onExport: () => void;
  onDownload: (exportId: string) => void;
  onReplaceExport?: () => void;
  accessLogOffered: boolean;
  /** Whose account this is: an owner may delete it, a reviewer may not; unknown leaves the row out. */
  deletion: "owner" | "reviewer" | null;
  onDelete: () => void;
}) {
  const detail = exportRow?.detail ?? null;
  const exportButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (retryButton.current && !retryButton.current.isConnected) {
      exportButton.current?.focus({ preventScroll: true });
      retryButton.current = null;
    }
  }, [detail?.kind]);
  return (
    <Section id={HOME_YOUR_DATA_ANCHOR} title="Your data">
      {importControl}
      {exportRow && (
        <>
          <Row title="Export everything" meta={exportRow.description}>
            <Button
              ref={exportButton}
              size="row"
              working={exportBusy || exportRow.busy}
              onClick={onExport}
            >
              {exportBusy || exportRow.busy ? "Preparing…" : "Export"}
            </Button>
          </Row>
          <Collapse open={Boolean(exportMessage)}>
            <div className={styles.inlineStatus} role="alert">
              {exportMessage}
            </div>
          </Collapse>
          <Collapse open={detail !== null} className={styles.exportDetail}>
            {detail?.kind === "packing" && (
              <div className={`${styles.detail} ${styles.detailColumn}`} role="status">
                <span className={styles.detailText}>{detail.text}</span>
                <div className={styles.pack} aria-hidden="true">
                  <div className={styles.packRun} />
                </div>
                {onReplaceExport && (
                  <Button size="row" variant="ghost" onClick={onReplaceExport}>
                    Start over…
                  </Button>
                )}
              </div>
            )}
            {detail?.kind === "ready" && (
              <div className={styles.detail}>
                <span className={styles.detailLead}>
                  <span className={styles.dot} aria-hidden="true" />
                  <span className={styles.detailText}>{detail.text}</span>
                </span>
                <Button
                  size="row"
                  variant="primary"
                  working={downloadBusy}
                  onClick={() => onDownload(detail.exportId)}
                >
                  {downloadBusy ? "Preparing…" : "Download"}
                </Button>
              </div>
            )}
            {detail?.kind === "failed" && (
              <div className={styles.detail}>
                <span className={styles.detailLead}>
                  <span className={styles.dot} aria-hidden="true" />
                  <span className={`${styles.detailText} ${styles.detailStrong}`}>
                    {detail.text}
                  </span>
                </span>
                <Button
                  size="row"
                  working={exportBusy}
                  onClick={(event) => {
                    retryButton.current = event.currentTarget;
                    onExport();
                  }}
                >
                  Try again
                </Button>
              </div>
            )}
            {detail?.kind === "expired" && (
              <div className={styles.detail}>
                <span className={styles.detailLead}>
                  <span className={`${styles.dot} ${styles.dotQuiet}`} aria-hidden="true" />
                  <span className={styles.detailText}>{detail.text}</span>
                </span>
              </div>
            )}
          </Collapse>
        </>
      )}
      {accessLogOffered && <RowLink title="Access log" href={productHref("/exomem/access-log")} />}
      {deletion === "owner" && (
        <RowButton title="Delete Evermatter" aria-haspopup="dialog" onClick={onDelete} />
      )}
      {deletion === "reviewer" && (
        <Row
          title="Delete Evermatter"
          meta="Not on a reviewer account. We delete it when the review ends."
        />
      )}
    </Section>
  );
}

/** Ends every sign-in of the account, this browser's too: the second press does it. */
export function SignOutEverywhere({
  email,
  onAsk,
  onSignOut,
}: {
  /** Where the next sign-in code goes. An address that the person does not know stops them here. */
  email: string | null;
  /** Reads the address again, which another browser can have changed since this page opened. */
  onAsk: () => void;
  onSignOut: () => Promise<boolean>;
}) {
  const [step, setStep] = useState<"rest" | "confirm" | "working" | "failed">("rest");
  const press = useRef<HTMLButtonElement>(null);
  const asking = step !== "rest";

  async function signOut() {
    setStep("working");
    // Home then leaves for the sign-in page, and the row goes on working until it does.
    if (!(await onSignOut())) setStep("failed");
  }

  return (
    <div className={`${styles.row} ${styles.rowWraps}`}>
      {/* The button keeps its name, so the question and a failure are read out from here. */}
      <span className={styles.rowText} aria-live="polite">
        <span className={styles.rowTitle}>{asking ? "Sign out everywhere?" : "Your browsers"}</span>
        <span className={styles.rowMeta}>
          {step === "failed" ? (
            "That didn’t finish. Try again in a minute."
          ) : asking ? (
            <>
              You’ll need to sign in again
              {email && (
                <>
                  {" "}
                  with a code sent to <strong>{email}</strong>
                </>
              )}
              . Your apps stay connected. If somebody else got in, disconnect every app under{" "}
              <HomeLink to="apps" className={styles.inlineButton}>
                Apps
              </HomeLink>
              , then connect yours again. A stranger’s app can look the same as yours.
            </>
          ) : (
            "Signs out this browser too"
          )}
        </span>
      </span>
      <span className={styles.rowActions}>
        {asking && (
          <Button
            size="row"
            disabled={step === "working"}
            onClick={() => {
              setStep("rest");
              press.current?.focus({ preventScroll: true });
            }}
          >
            Cancel
          </Button>
        )}
        <Button
          ref={press}
          size="row"
          variant={asking ? "primary" : "secondary"}
          working={step === "working"}
          onClick={(event) => {
            if (!asking) {
              setStep("confirm");
              onAsk();
            }
            // The second press of a double click answers no question.
            else if (event.detail < 2) void signOut();
          }}
        >
          {step === "working" ? "Signing out…" : "Sign out everywhere"}
        </Button>
      </span>
    </div>
  );
}
