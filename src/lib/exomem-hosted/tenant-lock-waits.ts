/**
 * The tenant lock's notified wait (task 5.14), dark behind `EXOMEM_TENANT_LOCK`, and the one gate
 * in front of an export or a deletion of a locked cell.
 *
 * An owner who has lost every unlock secret can still export, delete or re-key: they ask with a
 * fresh emailed code and, when the account holds a passkey or an authenticator app, a recent check
 * of one; the owner is told at once, and the request can run only after the configured wait
 * (never under three days, which the database enforces) and for as long again after that. Any
 * unlock ceremony cancels it until it is used. Using it proves the start factors again, so a matured wait
 * is no bearer capability.
 */

import {
  keysSideRecords,
  verifyCeremonyProof,
  type CeremonyArguments,
  type CeremonyProof,
} from "./ceremony-proof";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { takeFreshEmailCheck } from "./email-check";
import { exomemErrors } from "./errors";
import {
  lockFactorAccount,
  requireRecentFactorCheck,
  type ActorSession,
  type FactorAccount,
  type FactorActor,
} from "./sign-in-factor-state";
import { acceptLockCeremony, requireEnrolmentFinished, requireLockActor } from "./tenant-lock";
import { tenantLockWaitHours } from "./tenant-lock-config";
import { tenantLockEnabled } from "./tenant-lock-switch";
import { queueTenantLockNotice, type TenantLockNoticeAccount } from "./tenant-lock-notices";
import { lockTotpPasses } from "./tenant-lock-totp";

type OwnerActor = Extract<FactorActor, { kind: "owner" }>;

// The cell lock-state writer of task 5.2 ends a cell's live waits when the cell locks.

/**
 * The operations a wait can authorise: each is one gate that calls `takeMaturedTenantLockWait`.
 * Migration 0121's CHECK holds the same closed set, so a value added here fails until it is added
 * there too.
 */
const TENANT_LOCK_WAIT_OPERATIONS = ["rekey", "export", "delete"] as const;
export type TenantLockWaitOperation = (typeof TENANT_LOCK_WAIT_OPERATIONS)[number];

export function isTenantLockWaitOperation(value: unknown): value is TenantLockWaitOperation {
  return TENANT_LOCK_WAIT_OPERATIONS.some((operation) => operation === value);
}

export type TenantLockWait = {
  waitId: string;
  operation: TenantLockWaitOperation;
  state: "waiting" | "matured";
  requestedAt: string;
  dueAt: string;
  closesAt: string;
};

type WaitRow = {
  wait_id: string;
  operation: TenantLockWaitOperation;
  state: "waiting" | "matured";
  requested_at: Date;
  due_at: Date;
  closes_at: Date;
};

function waitOf(row: WaitRow): TenantLockWait {
  return {
    waitId: row.wait_id,
    operation: row.operation,
    state: row.state,
    requestedAt: row.requested_at.toISOString(),
    dueAt: row.due_at.toISOString(),
    closesAt: row.closes_at.toISOString(),
  };
}

async function activeCell(tx: ExomemSql, tenantId: string): Promise<string | null> {
  const { rows } = await tx`
    /* exomem:tenant-lock-wait-active-cell */
    SELECT exomem_cloud_active_cell_id(${tenantId}::uuid) AS cell_id
  `;
  return (rows[0]?.cell_id as string | null | undefined) ?? null;
}

/**
 * The tenant's live cell when that cell is locked, else null, after the tenant row lock that
 * serializes ceremonies, waits and the gated operations. It reads the live cell's own lock record,
 * never the tenant's: a deleted cell keeps its record, and an account whose locked cell is gone
 * must still export a new cell and delete itself without a secret. With the switch off it locks
 * and reads nothing.
 */
export async function lockedLiveCell(tx: ExomemSql, tenantId: string): Promise<string | null> {
  if (!tenantLockEnabled()) return null;
  await tx`
    /* exomem:tenant-lock-live-cell-lock-tenant */
    SELECT id FROM exomem_tenants WHERE id = ${tenantId}::uuid FOR UPDATE
  `;
  const { rows } = await tx`
    /* exomem:tenant-lock-live-cell */
    SELECT keys.cell_id FROM exomem_tenant_lock_keys AS keys
    WHERE keys.tenant_id = ${tenantId}::uuid
      AND keys.cell_id = exomem_cloud_active_cell_id(${tenantId}::uuid)
      AND keys.first_tenant_locked_statement_at IS NOT NULL
  `;
  return (rows[0]?.cell_id as string | undefined) ?? null;
}

/**
 * The tenant's live wait for the cell, if any, for Home's lock status. Its state and window follow
 * the clock as the use does (`takeMaturedTenantLockWait`), not the sweep's lagging state change,
 * so Home never says "waiting" about a wait the export would already accept.
 */
export async function readLiveTenantLockWait(
  tx: ExomemSql,
  tenantId: string,
  cellId: string
): Promise<TenantLockWait | null> {
  const { rows } = await tx`
    /* exomem:tenant-lock-wait-live */
    SELECT wait_id, operation,
           CASE WHEN due_at <= now() THEN 'matured' ELSE 'waiting' END AS state,
           requested_at, due_at, closes_at
    FROM exomem_tenant_lock_waits
    WHERE tenant_id = ${tenantId}::uuid AND cell_id = ${cellId}
      AND state IN ('waiting', 'matured') AND closes_at > now()
  `;
  const row = rows[0] as WaitRow | undefined;
  return row ? waitOf(row) : null;
}

/**
 * The start factors, checked at the start and again at each use: a recent passkey or
 * authenticator-app check when the account holds either (the factor-change rule, reused), then a
 * passed email check of this session, used here.
 */
async function requireWaitFactors(
  tx: ExomemSql,
  actor: OwnerActor,
  account: FactorAccount,
  session: ActorSession
): Promise<void> {
  requireRecentFactorCheck(account, session);
  if (!(await takeFreshEmailCheck(tx, actor))) throw exomemErrors.emailCheckRequired();
}

/**
 * Starts a wait for one operation on the tenant's live cell: an owner session with the lock on and
 * the start factors. The start notice is queued in the insert's transaction, so it goes out
 * exactly once.
 */
export async function startTenantLockWait(
  actor: FactorActor,
  input: { operation: TenantLockWaitOperation }
): Promise<TenantLockWait> {
  requireLockActor(actor);
  const hours = tenantLockWaitHours();
  return withExomemTransaction(async (tx) => {
    const { account, session } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    const cellId = await lockedLiveCell(tx, account.tenantId);
    if (!cellId) throw exomemErrors.tenantLockWaitNotNeeded();
    await requireWaitFactors(tx, actor, account, session);
    const { rows } = await tx`
      /* exomem:tenant-lock-wait-start */
      INSERT INTO exomem_tenant_lock_waits (
        cell_id, tenant_id, operation, due_at, closes_at, start_notified_at
      )
      VALUES (
        ${cellId}, ${account.tenantId}::uuid, ${input.operation},
        now() + ${hours} * interval '1 hour', now() + 2 * ${hours} * interval '1 hour', now()
      )
      ON CONFLICT (tenant_id) WHERE state IN ('waiting', 'matured') DO NOTHING
      RETURNING wait_id, operation, state, requested_at, due_at, closes_at
    `;
    const row = rows[0] as WaitRow | undefined;
    if (!row) throw exomemErrors.tenantLockWaitLive();
    await queueTenantLockNotice(tx, account, {
      change: "wait_started",
      dedupeKey: `wait_started:${row.wait_id}`,
      retryAt: row.due_at,
    });
    return waitOf(row);
  });
}

/**
 * Cancels the tenant's live wait under a `cancelLockWait` ceremony of the live cell. The proof
 * alone authorises it: a cancel only takes authority away, so it asks for no app code that a
 * locked or lost authenticator would make impossible.
 */
export async function cancelTenantLockWait(
  actor: FactorActor,
  input: { proof: CeremonyProof }
): Promise<{ cancelled: boolean }> {
  requireLockActor(actor);
  return withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    const cellId = await activeCell(tx, account.tenantId);
    if (!cellId) throw exomemErrors.notFound();
    await verifyCeremonyProof(tx, {
      op: "cancelLockWait",
      args: {},
      sessionId: actor.sessionId,
      cell: cellId,
      proof: input.proof,
      records: keysSideRecords,
    });
    const { cancelledWaitIds } = await acceptLockCeremony(tx, account, cellId);
    return { cancelled: cancelledWaitIds.length > 0 };
  });
}

/**
 * Uses the tenant's matured wait for `operation` in the caller's transaction, which must be the
 * one that performs the operation, so the wait is `used` exactly when the operation commits. It
 * re-proves the start factors at the moment of use. The re-key start of task 5.13 calls this with
 * `"rekey"`, after `lockFactorAccount` in the transaction that places the re-key marker.
 *
 * A wait counts as matured by its due time, not by the sweep's state change, so a late sweep
 * never holds back an owner whose wait is over. Not exported until the re-key start calls it.
 */
async function takeMaturedTenantLockWait(
  tx: ExomemSql,
  actor: OwnerActor,
  factors: { account: FactorAccount; session: ActorSession },
  input: { cellId: string; operation: TenantLockWaitOperation }
): Promise<{ waitId: string }> {
  const { account, session } = factors;
  const { rows } = await tx`
    /* exomem:tenant-lock-wait-use-read */
    SELECT wait_id, closes_at, due_notified_at IS NULL AS due_unnotified
    FROM exomem_tenant_lock_waits
    WHERE tenant_id = ${account.tenantId}::uuid AND cell_id = ${input.cellId}
      AND operation = ${input.operation} AND state IN ('waiting', 'matured')
      AND due_at <= now() AND closes_at > now()
    FOR UPDATE
  `;
  const wait = rows[0] as { wait_id: string; closes_at: Date; due_unnotified: boolean } | undefined;
  if (!wait) throw exomemErrors.tenantLockUnlockRequired();
  const waitId = wait.wait_id;
  await requireWaitFactors(tx, actor, account, session);
  await tx`
    /* exomem:tenant-lock-wait-use */
    UPDATE exomem_tenant_lock_waits
    SET state = 'used', ended_at = now(), due_notified_at = COALESCE(due_notified_at, now())
    WHERE wait_id = ${waitId}::uuid
  `;
  // A deletion's own lifecycle email tells the owner: the outbox drops a lock notice once the
  // account is deletion_pending, so one queued here could never send.
  if (input.operation !== "delete") {
    // A use between the due time and the next sweep would skip the due notice; it goes first.
    if (wait.due_unnotified) {
      await queueTenantLockNotice(tx, account, {
        change: "wait_due",
        dedupeKey: `wait_due:${waitId}`,
        retryAt: wait.closes_at,
      });
    }
    await queueTenantLockNotice(tx, account, {
      change: "wait_used",
      dedupeKey: `wait_used:${waitId}`,
    });
  }
  return { waitId };
}

/**
 * The one gate in front of an export or a deletion of a locked cell, run in that operation's
 * transaction after the tenant row lock: an owner session, then either the cell's ceremony proof
 * for the operation (with the app code when enrolled, as every lock ceremony asks) or the
 * tenant's matured wait for it with the start factors.
 */
export async function authorizeLockedCellOperation<
  O extends "exportLockedCell" | "deleteLockedCell",
>(
  tx: ExomemSql,
  actor: OwnerActor,
  input: {
    cellId: string;
    ceremony: O;
    args: CeremonyArguments[O];
    wait: TenantLockWaitOperation;
    proof: CeremonyProof | null;
    totpCode: string | null;
  }
): Promise<{ via: "ceremony" | "wait"; account: FactorAccount }> {
  const { account, session } = await lockFactorAccount(tx, actor);
  requireEnrolmentFinished(account);
  if (!input.proof) {
    await takeMaturedTenantLockWait(
      tx,
      actor,
      { account, session },
      {
        cellId: input.cellId,
        operation: input.wait,
      }
    );
    return { via: "wait", account };
  }
  // The proof comes first, as in every lock ceremony: a caller without the unwrapped key never
  // reaches the app-code check, so it cannot spend the owner's misses or test code guesses.
  await verifyCeremonyProof(tx, {
    op: input.ceremony,
    args: input.args,
    sessionId: actor.sessionId,
    cell: input.cellId,
    proof: input.proof,
    records: keysSideRecords,
  });
  if (!(await lockTotpPasses(tx, account, input.totpCode))) throw exomemErrors.factorRefused();
  await acceptLockCeremony(tx, account, input.cellId);
  return { via: "ceremony", account };
}

const SWEEP_LIMIT = 100;

export type TenantLockWaitSweepResult = { matured: number; expired: number };

async function noticeAccount(
  tx: ExomemSql,
  tenantId: string
): Promise<TenantLockNoticeAccount | null> {
  const { rows } = await tx`
    /* exomem:tenant-lock-wait-sweep-owner */
    SELECT owner.email::text AS email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE tenant.id = ${tenantId}::uuid
  `;
  const row = rows[0] as
    | {
        email: string;
        time_zone: string | null;
        email_scheme: TenantLockNoticeAccount["emailScheme"];
        theme_choice: TenantLockNoticeAccount["themeChoice"];
      }
    | undefined;
  return row
    ? {
        tenantId,
        email: row.email,
        timeZone: row.time_zone,
        emailScheme: row.email_scheme,
        themeChoice: row.theme_choice,
      }
    : null;
}

/**
 * The minute sweep's wait lane: a wait past its finish window expires, then each due wait matures
 * and queues its due notice once, in bounded statements. Runs with the switch off too, where the
 * table holds no rows.
 */
export async function sweepTenantLockWaits(
  limit = SWEEP_LIMIT
): Promise<TenantLockWaitSweepResult> {
  const bounded = Math.max(1, Math.min(Math.floor(limit), 1_000));
  // The candidates take their row locks in the subquery, so SKIP LOCKED leaves a wait that a use
  // or a cancel holds to that transaction instead of overwriting it after it commits.
  const expired = await executeExomemSql`
    /* exomem:tenant-lock-wait-sweep-expire */
    UPDATE exomem_tenant_lock_waits SET state = 'expired', ended_at = now()
    WHERE wait_id IN (
      SELECT wait_id FROM exomem_tenant_lock_waits
      WHERE state IN ('waiting', 'matured') AND closes_at <= now()
      ORDER BY closes_at LIMIT ${bounded}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING wait_id
  `;
  const due = await executeExomemSql`
    /* exomem:tenant-lock-wait-sweep-due-candidates */
    SELECT wait_id, tenant_id FROM exomem_tenant_lock_waits
    WHERE state = 'waiting' AND due_at <= now() AND closes_at > now()
    ORDER BY due_at LIMIT ${bounded}
  `;
  let matured = 0;
  for (const candidate of due.rows as { wait_id: string; tenant_id: string }[]) {
    const marked = await withExomemTransaction(async (tx) => {
      // The tenant row first, in the order a use and a cancel take it: locking the wait first
      // deadlocks against them on the notice insert's foreign-key check of the tenant row.
      await tx`
        /* exomem:tenant-lock-wait-sweep-lock-tenant */
        SELECT id FROM exomem_tenants WHERE id = ${candidate.tenant_id}::uuid FOR UPDATE
      `;
      // The mark rechecks the state it was selected under, so a wait cancelled or used since
      // gets no due notice, and a racing sweep's mark matches nothing.
      const { rows } = await tx`
        /* exomem:tenant-lock-wait-sweep-mature */
        UPDATE exomem_tenant_lock_waits SET state = 'matured', due_notified_at = now()
        WHERE wait_id = ${candidate.wait_id}::uuid AND state = 'waiting'
          AND due_notified_at IS NULL
        RETURNING closes_at
      `;
      const row = rows[0] as { closes_at: Date } | undefined;
      if (!row) return false;
      const account = await noticeAccount(tx, candidate.tenant_id);
      if (account) {
        await queueTenantLockNotice(tx, account, {
          change: "wait_due",
          dedupeKey: `wait_due:${candidate.wait_id}`,
          retryAt: row.closes_at,
        });
      }
      return true;
    });
    if (marked) matured += 1;
  }
  return { matured, expired: expired.rows.length };
}
