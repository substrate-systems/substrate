-- Migration 0126 — paddle_subscriptions
-- Hosted Backup v2 (subscriptions). Contract: ../hosted-backup-contract.md §10.
--
-- One record per provider subscription. A person can have more than one at a
-- time; their row in `subscriptions` is derived from these records.
--
-- Additive: nothing is copied and nothing that serves today reads or writes
-- this table. A person's present row becomes the record of its own
-- subscription when their next event arrives, so no one changes state here.
--
-- After a rollback, empty this table before the new code runs again: the old
-- code writes only the person's row, so a record can have missed the end of a
-- subscription that the row no longer shows.

CREATE TABLE paddle_subscriptions (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  paddle_subscription_id text NOT NULL UNIQUE,
  paddle_customer_id text,
  status text NOT NULL CHECK (status IN ('active', 'grace', 'paused', 'cancelled')),
  plan text,
  -- Every missed payment since the newest event that ended an unpaid period.
  past_due_at timestamptz[] NOT NULL DEFAULT '{}',
  -- Provider time of that newest event.
  settled_at timestamptz,
  cancel_started_at timestamptz,
  current_period_end timestamptz,
  scheduled_cancel_at timestamptz,
  provider_event_occurred_at timestamptz,
  provider_event_id text,
  PRIMARY KEY (user_id, paddle_subscription_id)
);

CREATE INDEX paddle_subscriptions_customer_idx
  ON paddle_subscriptions (paddle_customer_id);
