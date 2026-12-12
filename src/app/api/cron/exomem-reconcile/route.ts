import { accessLogEnabled, pruneAccessLogAuth } from "@/lib/exomem-hosted/cloud-access-log";
import { NextRequest, NextResponse } from "next/server";
import { verifyHostedSchedulerAuth } from "@/lib/exomem-hosted/scheduler-auth";
import { runBoundedPaddleReconcile } from "@/lib/exomem-hosted/paddle-reconciliation-runtime";
import { expireCloudAwaitingCheckoutTenants } from "@/lib/exomem-hosted/cloud-admission";
import { runBoundedCloudReconcile } from "@/lib/exomem-hosted/cloud-lifecycle";
import { retryPendingCloudCancellationNotices } from "@/lib/exomem-hosted/cloud-cancellation-notice";
import { runBoundedCloudDeletionFinish } from "@/lib/exomem-hosted/cloud-deletion-finish";
import { runBoundedPaddleReceiptContacts } from "@/lib/exomem-hosted/paddle-receipt-contact";
import { pruneExpiredExomemEmailChanges } from "@/lib/exomem-hosted/email-change";
import {
  pruneIssuanceState,
  type IssuancePruneResult,
} from "@/lib/exomem-hosted/issuance-maintenance";
import { pruneExpiredOAuthState } from "@/lib/exomem-hosted/oauth-store";
import { pruneExpiredSignInFactorState } from "@/lib/exomem-hosted/sign-in-factor-retention";
import { pruneExpiredRestorePreviews } from "@/lib/exomem-hosted/cloud-restore-requests";
import {
  promoteWaitlistedPeople,
  pruneStaleSelfServeRecords,
  type SelfServePruneResult,
  type WaitlistPromotionResult,
} from "@/lib/exomem-hosted/self-serve-admission";

// Task 3.4/3.7's time-driven Cloud sweep (design D1/D4): the 7-day
// awaiting-checkout expiry, the day-30 cancelled -> deleted transition that no
// webhook ever fires, the retry of a cancellation notice whose send failed
// (D4), the waitlist promotion into slots those steps freed and the self-serve
// retention, and the Cloud deletion finish of every confirmed account
// deletion (D4).
async function runCloudLane(): Promise<{
  expired: number;
  activationsSkipped: number;
  /** Unpaid holds that Paddle time did not reach this tick; null when the expiry lane failed. */
  expiriesDeferred: number | null;
  reconciled: number;
  deleted: number;
  /** Lapsed cells kept because Paddle could not settle their checkout; null when the sweep failed. */
  cellsWaitingForPaddle: number | null;
  noticesRetried: number;
  noticesSent: number;
  deletionsFinished: number;
  deletionsPending: number;
  deletionsFailed: number;
  waitlistPromotion: WaitlistPromotionResult | { status: "failed"; promoted: null; settled: null };
  selfServePruned: SelfServePruneResult | null;
  restorePreviewsPruned: number | null;
}> {
  // Security review finding 8: expiry and the reconcile sweep run
  // independently — a failure in one (each already isolates its own
  // per-tenant failures) must not prevent the other from running this tick.
  const [expiryResult, sweepResult, noticeResult, restorePreviewResult] = await Promise.allSettled([
    expireCloudAwaitingCheckoutTenants(),
    runBoundedCloudReconcile({ maxTenants: 200 }),
    retryPendingCloudCancellationNotices(),
    pruneExpiredRestorePreviews(),
  ]);
  if (expiryResult.status === "rejected") {
    console.error("exomem-cloud: awaiting-checkout expiry lane failed");
  }
  if (sweepResult.status === "rejected") {
    console.error("exomem-cloud: lifecycle reconcile sweep lane failed");
  }
  if (noticeResult.status === "rejected") {
    console.error("exomem-cloud: cancellation notice retry lane failed");
  }
  if (restorePreviewResult.status === "rejected") {
    console.error("exomem-cloud: restore preview retention lane failed");
  }
  // Waitlist promotion runs after expiry and the sweep, so a slot they freed
  // goes to the oldest waiting person in the same tick. It is isolated: its
  // failure is reported as failed, never as zero promotions.
  let waitlistPromotion:
    | WaitlistPromotionResult
    | { status: "failed"; promoted: null; settled: null };
  try {
    waitlistPromotion = await promoteWaitlistedPeople({ maxPromotions: 20 });
  } catch {
    console.error("exomem-cloud: waitlist promotion lane failed");
    waitlistPromotion = { status: "failed", promoted: null, settled: null };
  }
  // Retention runs whatever the admission setting (see
  // pruneStaleSelfServeRecords). `null` reports a failed run, never zero.
  let selfServePruned: SelfServePruneResult | null;
  try {
    selfServePruned = await pruneStaleSelfServeRecords();
  } catch {
    console.error("exomem-cloud: self-serve retention lane failed");
    selfServePruned = null;
  }
  // D4 "Cloud deletion finish": after the sweep has deleted the cell rows of
  // confirmed deletions, cancel their billing and scrub them. Each tenant is
  // isolated inside the finish; a failure of the lane itself counts nothing.
  let deletions = { finished: 0, pending: 0, failed: 0 };
  try {
    deletions = await runBoundedCloudDeletionFinish({ maxTenants: 25, timeBudgetMs: 8_000 });
  } catch {
    console.error("exomem-cloud: account deletion finish lane failed");
  }
  const expiryOutcomes = expiryResult.status === "fulfilled" ? expiryResult.value : [];
  const sweep =
    sweepResult.status === "fulfilled" ? sweepResult.value : { reconciled: 0, deleted: 0 };
  const notices =
    noticeResult.status === "fulfilled" ? noticeResult.value : { attempted: 0, sent: 0 };
  return {
    expired: expiryOutcomes.filter((outcome) => outcome.outcome === "expired").length,
    activationsSkipped: expiryOutcomes.filter((outcome) => outcome.outcome === "skipped").length,
    expiriesDeferred:
      expiryResult.status === "fulfilled"
        ? expiryResult.value.filter((outcome) => outcome.outcome === "deferred").length
        : null,
    reconciled: sweep.reconciled,
    deleted: sweep.deleted,
    cellsWaitingForPaddle:
      sweepResult.status === "fulfilled" ? sweepResult.value.waitingForPaddle : null,
    noticesRetried: notices.attempted,
    noticesSent: notices.sent,
    deletionsFinished: deletions.finished,
    deletionsPending: deletions.pending,
    deletionsFailed: deletions.failed,
    waitlistPromotion,
    selfServePruned,
    restorePreviewsPruned: restorePreviewResult.status === "fulfilled" ? restorePreviewResult.value : null,
  };
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!verifyHostedSchedulerAuth(request).ok) {
    return NextResponse.json(
      { success: false, error: { code: "UNAUTHENTICATED" } },
      { status: 401, headers: { "cache-control": "no-store" } }
    );
  }
  // Set once the issuance lane has run, so the failure response can report it too.
  let issuancePruned: IssuancePruneResult | null = null;
  try {
    // The OAuth lane deletes expired codes and tokens and gives back the slots
    // of clients that can no longer be used (reclaim-oauth-client-slots). The
    // issuance lane prunes the issuance log and the download ticket rows. Both
    // are bounded per run and run beside the other lanes, so a failure in any
    // one still lets the others finish this tick before the route reports it.
    const [
      paddleResult,
      cloudResult,
      oauthResult,
      contactsResult,
      changesResult,
      accessLogResult,
      signInFactorResult,
      issuanceResult,
    ] = await Promise.allSettled([
      runBoundedPaddleReconcile({
        maxSubscriptions: 5,
        timeBudgetMs: 8_000,
      }),
      runCloudLane(),
      pruneExpiredOAuthState(),
      runBoundedPaddleReceiptContacts({ maxContacts: 5, timeBudgetMs: 8_000 }),
      pruneExpiredExomemEmailChanges(),
      accessLogEnabled() ? pruneAccessLogAuth() : Promise.resolve(null),
      pruneExpiredSignInFactorState(),
      pruneIssuanceState(),
    ]);
    // The prune logs and reports a failed part as null. A failed part counts as a failed lane,
    // so the log's retention never stops without the route saying so.
    if (issuanceResult.status === "rejected")
      console.error("exomem-issuance: retention lane failed");
    issuancePruned =
      issuanceResult.status === "fulfilled"
        ? issuanceResult.value
        : { records: null, tickets: null };
    const issuanceFailed = issuancePruned.records === null || issuancePruned.tickets === null;
    if (oauthResult.status === "rejected") {
      console.error("exomem-oauth: expired state and client retirement lane failed");
    }
    if (contactsResult.status === "rejected") console.error("exomem: receipt contact lane failed");
    if (changesResult.status === "rejected")
      console.error("exomem: expired email change cleanup failed");
    if (signInFactorResult.status === "rejected")
      console.error("exomem: expired sign-in factor state cleanup failed");
    if (
      signInFactorResult.status === "rejected" ||
      accessLogResult.status === "rejected" ||
      contactsResult.status === "rejected" ||
      changesResult.status === "rejected" ||
      paddleResult.status === "rejected" ||
      cloudResult.status === "rejected" ||
      oauthResult.status === "rejected" ||
      issuanceFailed
    ) {
      throw new Error("EXOMEM_RECONCILIATION_LANE_FAILED");
    }
    const paddle = paddleResult.value;
    return NextResponse.json(
      {
        success: true,
        result: {
          paddle: {
            configured: paddle.configured,
            attempted: paddle.attempted,
            applied: paddle.applied,
            duplicate: paddle.duplicate,
            stale: paddle.stale,
            ignored: paddle.ignored,
            failed: paddle.failed,
          },
          cloud: cloudResult.value,
          receiptContacts: contactsResult.value,
          emailChangesPruned: changesResult.value,
          accessLogAuthPruned: accessLogResult.value,
          signInFactorStatePruned: signInFactorResult.value,
          issuancePruned,
          oauth: {
            disabledCimd: oauthResult.value.disabledCimd,
            retiredAutoRegistered: oauthResult.value.retired.autoRegistered,
            retiredGeneric: oauthResult.value.retired.generic,
            retiredUnusedGeneric: oauthResult.value.retired.unusedGeneric,
            signouts: oauthResult.value.signouts,
            partitionRecounts: oauthResult.value.partitionRecounts,
          },
        },
      },
      { headers: { "cache-control": "no-store" } }
    );
  } catch {
    // The underlying failure may carry a private provider cause. The cron
    // boundary deliberately emits only a stable code and no caught object.
    return NextResponse.json(
      {
        success: false,
        error: { code: "CONTROL_PLANE_UNAVAILABLE", retryable: true },
        // The counts, or null for a failed part, whichever lane failed. Absent only when the
        // failure came before the issuance lane ran.
        ...(issuancePruned ? { issuancePruned } : {}),
      },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }
}
