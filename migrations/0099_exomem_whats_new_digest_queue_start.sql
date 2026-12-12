-- OpenSpec change send-monthly-whats-new-digest: the digest's daily limit.
--
-- queue_started_at is when the delivery job queued the month's first page; NULL
-- until then. The approval page forecasts the month's sending days from it.
--
-- unqueued_at_expiry is how many owners were still to queue when the delivery
-- job closed the month at its expiry, counted at that moment; NULL for a month
-- that queued every owner. The page shows this stored count, not a recount.
--
-- The fan-out's allowance is the daily limit less the digests pending or leased
-- and those sent in the last 24 hours (whats-new-digest/fan-out.ts). The partial
-- index below lets that count read only the sent digests of the last 24 hours;
-- the pending part reads the claim index's digest tier.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_whats_new_digest_months
  ADD COLUMN queue_started_at timestamptz,
  ADD COLUMN unqueued_at_expiry integer,
  ADD CONSTRAINT exomem_whats_new_digest_months_queue_started_check
    CHECK (queue_started_at IS NULL OR state IN ('ready_to_queue', 'queued', 'skipped')),
  ADD CONSTRAINT exomem_whats_new_digest_months_unqueued_check
    CHECK (unqueued_at_expiry IS NULL OR (unqueued_at_expiry >= 0 AND state IN ('queued', 'skipped')));

CREATE INDEX exomem_email_outbox_digest_sent_idx
  ON exomem_email_outbox (sent_at)
  WHERE kind = 'whats_new_digest' AND state = 'sent';
