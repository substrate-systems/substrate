"use client";

import { useState } from "react";
import { Button } from "@/components/exomem/Button";
import { postPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import { tenantLockNoticeSentence } from "@/lib/exomem/tenant-lock-notice-copy";
import { lockCopy } from "../_lock/copy";
import styles from "../_lock/lock.module.css";
import type { LockNotice } from "./home-api";
import { dayMonthTime } from "./home-format";

/** The tenant-lock custody notices Home shows until their owner dismisses them. */
export function TenantLockNoticeRows({
  notices,
  onDismissed,
}: {
  notices: LockNotice[];
  onDismissed: (noticeId: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (notices.length === 0) return null;

  const dismiss = async (noticeId: string) => {
    setBusy(noticeId);
    setFailed(null);
    try {
      await postPrivateJson("/api/exomem/cloud/lock/notices/dismiss", { noticeId });
      onDismissed(noticeId);
    } catch {
      setFailed(noticeId);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {notices.map((notice) => (
        <div className={styles.row} key={notice.noticeId}>
          <div className={styles.text}>
            <span className={styles.title}>
              {tenantLockNoticeSentence(notice.change, notice.operation)}
            </span>
            <span className={styles.meta}>{dayMonthTime(notice.occurredAt)}</span>
            {failed === notice.noticeId && (
              <span className={styles.meta} role="alert">
                {lockCopy.failed}
              </span>
            )}
          </div>
          <Button
            size="detail"
            working={busy === notice.noticeId}
            onClick={() => void dismiss(notice.noticeId)}
          >
            Dismiss
          </Button>
        </div>
      ))}
    </>
  );
}
