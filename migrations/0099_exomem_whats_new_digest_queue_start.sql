-- OpenSpec change send-monthly-whats-new-digest: the digest's daily limit.
--
-- queue_started_at is when the delivery job queued the month's first page; NULL
-- until then. Each tick counts its pacing day from it by the database clock, so
-- a later tick never moves the plan.
--
-- pacing_day is the last pacing day on which a page was queued, and
-- pacing_day_count the digests queued on that day. A tick may queue the daily
-- limit less that count while the day is current, and the whole limit on a
-- later day (whats-new-digest/pacing.ts). A missed day is not made up, so no
-- day takes more than the limit from the email provider's daily allowance.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_whats_new_digest_months
  ADD COLUMN queue_started_at timestamptz,
  ADD COLUMN pacing_day integer,
  ADD COLUMN pacing_day_count integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT exomem_whats_new_digest_months_queue_started_check
    CHECK (queue_started_at IS NULL OR state IN ('ready_to_queue', 'queued', 'skipped')),
  ADD CONSTRAINT exomem_whats_new_digest_months_pacing_day_check
    CHECK (pacing_day IS NULL OR pacing_day >= 0),
  ADD CONSTRAINT exomem_whats_new_digest_months_pacing_day_count_check
    CHECK (pacing_day_count >= 0);
