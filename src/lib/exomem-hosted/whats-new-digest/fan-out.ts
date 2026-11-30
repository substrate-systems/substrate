/**
 * Queues the monthly digest (`send-monthly-whats-new-digest`, D3 and D4). It
 * runs in the per-minute delivery job, never in a request. Each tick takes the
 * month that the operator approved (`ready_to_queue`, past its `send_after`: a
 * month that went out on the standing switch waits a day for a stop) and queues one bounded
 * page of owners for it, in tenant id order after the last page, in one
 * transaction with the month's cursor. A page asks for the smaller of the batch
 * and the daily limit's allowance; when it holds fewer owners than it asked for,
 * no owner is left: the month becomes `queued` and no later tick scans it. A repeat adds nothing: the dedupe key is unique and the insert ignores a
 * key it already has.
 *
 * The owners come from `exomem_whats_new_digest_recipients()` (migration 0098)
 * in one statement, with the running release of each, so a page costs a fixed
 * number of statements whatever it holds. Each owner's notes are the selected
 * ones that the owner's cell runs (`owner-notes.ts`); an owner left with fewer
 * than 3 gets no row.
 *
 * A page holds at most the allowance: the daily limit less the digests
 * pending or leased and those sent in the last 24 hours, read from the outbox
 * (`countDigestsAgainstLimit`). So no 24 hours send more than the limit, even
 * when an outage or retries push two days' digests into one, and other mail
 * keeps room in the provider's daily allowance. Rows are ready at once: a row
 * dated a later day would sit in the claim's index, and an empty claim would
 * read past every one. Without a valid limit nothing is queued. Once the
 * month's digests would be expired, the tick queues none, closes the month and
 * stores how many owners it left.
 */

import { executeExomemSql, withExomemTransaction, type ExomemSql } from "../db";
import {
  enqueueExomemEmails,
  exomemEmailSendTier,
  type EnqueueExomemEmailInput,
} from "../email-outbox";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import { whatsNewDigestConfig } from "./config";
import { lockMonthToQueue, readSelectionNotes, recordQueuedPage } from "./months";
import type { MonthNote } from "./notes";
import { notesForRunningRelease } from "./owner-notes";
import { expiryOf } from "./pacing";
import { unsubscribeKeyConfigured } from "./unsubscribe";

// Bounds one tick's work, as service notices do (design D4); the daily limit, not this, sets a month's pace.
export const WHATS_NEW_DIGEST_FANOUT_BATCH = 200;

// Sorts before every tenant id (the database never generates it), so the first page needs no special case.
const BEFORE_EVERY_TENANT = "00000000-0000-0000-0000-000000000000";

/** The row's dedupe key: one digest per month and owner. */
function whatsNewDigestDedupeKey(month: string, tenantId: string): string {
  return `whats-new-digest:${month}:${tenantId}`;
}

type Candidate = {
  tenant_id: string;
  owner_email: string;
  time_zone: string | null;
  email_scheme: ExomemEmailScheme | null;
  theme_choice: ExomemThemeChoice | null;
  running_release: string | null;
};

/**
 * The digests still to queue for a month: the owners after `cursor` whose
 * running release leaves them 3 notes of `selection`. One statement, grouped by
 * release, so its cost does not grow with what the rows hold. The approval page
 * reads it to say how many days a ready month takes.
 */
export async function countDigestsLeftToQueue(
  cursor: string | null,
  selection: readonly MonthNote[],
  sql: ExomemSql = executeExomemSql
): Promise<number> {
  const { rows } = await sql`
    /* exomem:whats-new-digest-count-left-to-queue */
    SELECT recipient.running_release, count(*) AS owners
    FROM exomem_whats_new_digest_recipients() AS recipient
    WHERE recipient.tenant_id > ${cursor ?? BEFORE_EVERY_TENANT}::uuid
    GROUP BY recipient.running_release
  `;
  return rows.reduce(
    (total, row) =>
      notesForRunningRelease(selection, row.running_release as string | null)
        ? total + Number(row.owners)
        : total,
    0
  );
}

/**
 * The digests that count against the daily limit now: every digest pending or
 * leased (a retry included, whatever month it is for) and every one sent in the
 * last 24 hours. The allowance keeps this at or below the limit, so each part
 * reads at most about the limit rows: the pending part through the claim
 * index's digest tier, the sent part through `exomem_email_outbox_digest_sent_idx`
 * (migration 0099).
 */
export async function countDigestsAgainstLimit(sql: ExomemSql): Promise<number> {
  const { rows } = await sql`
    /* exomem:whats-new-digest-count-against-limit */
    SELECT
      (SELECT count(*) FROM exomem_email_outbox
       WHERE send_tier = ${exomemEmailSendTier("whats_new_digest")} AND kind = 'whats_new_digest'
         AND state IN ('pending', 'leased'))
      + (SELECT count(*) FROM exomem_email_outbox
         WHERE kind = 'whats_new_digest' AND state = 'sent' AND sent_at > now() - interval '24 hours')
      AS counted
  `;
  return Number(rows[0]?.counted ?? 0);
}

export async function fanOutWhatsNewDigestEmails(): Promise<{ enqueued: number }> {
  // The digest's unsubscribe link needs its key, and its pace needs the daily limit:
  // without either nothing is queued, and the approval page says so (describeOverview).
  const { dailyLimit } = whatsNewDigestConfig();
  if (!unsubscribeKeyConfigured() || dailyLimit === null) return { enqueued: 0 };
  return withExomemTransaction(async (tx) => {
    const month = await lockMonthToQueue(tx);
    if (!month) return { enqueued: 0 };
    const expiresAt = expiryOf(month.month);
    const expired = month.now.getTime() >= expiresAt.getTime();
    // Read after the month's lock, so an overlapping tick's rows are counted.
    const pageSize = expired
      ? 0
      : Math.min(
          WHATS_NEW_DIGEST_FANOUT_BATCH,
          Math.max(0, dailyLimit - (await countDigestsAgainstLimit(tx)))
        );
    if (!expired && pageSize === 0) return { enqueued: 0 };
    const selection = await readSelectionNotes(month.month, month.finalSelection, tx);
    if (!selection) {
      throw new Error("what's new digest: a selected note is missing from the stored files");
    }
    if (expired) {
      // Every row queued now would be expired already: queue none, close the month, and keep
      // how many owners it left, so the page shows that count rather than a later recount.
      await recordQueuedPage(tx, month.month, {
        cursor: null,
        queued: 0,
        done: true,
        unqueuedAtExpiry: await countDigestsLeftToQueue(month.cursor, selection, tx),
      });
      return { enqueued: 0 };
    }
    const { rows } = await tx`
      /* exomem:whats-new-digest-fanout-candidates */
      SELECT recipient.tenant_id, recipient.owner_email, recipient.time_zone,
             recipient.email_scheme, recipient.theme_choice, recipient.running_release
      FROM exomem_whats_new_digest_recipients() AS recipient
      WHERE recipient.tenant_id > ${month.cursor ?? BEFORE_EVERY_TENANT}::uuid
      ORDER BY recipient.tenant_id
      LIMIT ${pageSize}
    `;
    const owners = rows as Candidate[];
    const inputs: EnqueueExomemEmailInput<"whats_new_digest">[] = owners.flatMap((owner) =>
      notesForRunningRelease(selection, owner.running_release)
        ? [
            {
              kind: "whats_new_digest" as const,
              dedupeKey: whatsNewDigestDedupeKey(month.month, owner.tenant_id),
              recipient: owner.owner_email,
              recipientTimeZone: owner.time_zone,
              recipientEmailScheme: owner.email_scheme,
              recipientThemeChoice: owner.theme_choice,
              tenantId: owner.tenant_id,
              payload: { version: 1 as const, month: month.month, tenantId: owner.tenant_id },
              expiresAt,
            },
          ]
        : []
    );
    const queued = (await enqueueExomemEmails(tx, inputs)).length;
    await recordQueuedPage(tx, month.month, {
      cursor: owners.at(-1)?.tenant_id ?? null,
      queued,
      // A page shorter than its size read every owner left; a full one may have left some.
      done: owners.length < pageSize,
    });
    return { enqueued: queued };
  });
}
