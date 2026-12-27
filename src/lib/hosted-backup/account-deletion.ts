/**
 * GDPR account deletion per contract §12.
 *
 * Synchronous Postgres cascade delete + audit-log row. A durable Paddle
 * cancellation tombstone is required before deletion; the provider call is
 * best effort and retries from that tombstone. The cascade statement itself
 * enqueues the user's R2 prefix into r2_purge_queue (the audit log
 * keeps only sha256(userId), so the prefix would otherwise be lost); the
 * daily backup-gc cron drains the queue within the /account UI's promised
 * 24-hour window.
 */

import { createHash } from "node:crypto";
import {
  getPaddleIdentities,
  insertAccountDeletionAudit,
  deleteUserCascade,
  enqueuePaddleCancellationTombstone,
  markPaddleCancellationAttempt,
  splitByOwner,
} from "./db";
import { cancelPaddleSubscription, findRunningSubscriptions } from "./subscriptions";
import { userPrefix } from "./r2";

export type DeleteAccountResult = {
  deleted: boolean;
  paddleCancelled: boolean;
  r2PrefixForPurge: string;
};

export async function deleteAccount(userId: string): Promise<DeleteAccountResult> {
  // 1. Audit log row first — captures the intent even if a later step fails.
  const userIdHash = new Uint8Array(createHash("sha256").update(userId, "utf8").digest());
  await insertAccountDeletionAudit({ userIdHash, reason: "user_request" });

  // 2. Persist the cancellation obligation of every subscription that still
  // runs before deleting the only billing mapping. A persistence failure is
  // unsafe: abort rather than leave an uncancellable provider subscription with
  // no local identity. Paddle may know one that no event told us about; without
  // an answer the known ones have to do. One that may be another account's is
  // left running: cancelling it would end what someone else pays for.
  const known = await getPaddleIdentities(userId);
  const found = await splitByOwner(userId, (await findRunningSubscriptions(known)) ?? []);
  if (found.unowned.length > 0) {
    console.warn("[hosted-backup deleteAccount] not cancelled, the owner is not certain", {
      subscriptions: found.unowned.map((sub) => sub.paddleSubscriptionId),
    });
  }
  const running = new Set([...known.running, ...found.own.map((sub) => sub.paddleSubscriptionId)]);
  const obligations: Array<{ tombstoneId: string; paddleSubscriptionId: string }> = [];
  for (const paddleSubscriptionId of running) {
    const tombstoneId = await enqueuePaddleCancellationTombstone({
      userIdHash,
      paddleSubscriptionId,
    });
    obligations.push({ tombstoneId, paddleSubscriptionId });
  }
  let paddleCancelled = true; // also when there is nothing to cancel
  for (const { tombstoneId, paddleSubscriptionId } of obligations) {
    try {
      if (await cancelPaddleSubscription(paddleSubscriptionId)) {
        await markPaddleCancellationAttempt(tombstoneId, true);
      } else {
        paddleCancelled = false;
      }
    } catch (err) {
      paddleCancelled = false;
      console.error("[hosted-backup deleteAccount] paddle cancel threw:", err);
    }
  }

  // 3. Postgres cascade. FKs handle the rest.
  const removed = await deleteUserCascade(userId);

  return {
    deleted: removed > 0,
    paddleCancelled,
    r2PrefixForPurge: userPrefix(userId),
  };
}
