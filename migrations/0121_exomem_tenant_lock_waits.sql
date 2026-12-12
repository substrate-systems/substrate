-- Tenant-lock notified wait (make-cloud-cells-operator-resistant task 5.14). Dark launch: nothing
-- reads or writes this table unless EXOMEM_TENANT_LOCK is on.

CREATE TABLE exomem_tenant_lock_waits (
  wait_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cell_id text NOT NULL REFERENCES exomem_cloud_cells(cell_id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  -- A closed set that code implements: each value is one gate that accepts a matured wait.
  operation text NOT NULL CHECK (operation IN ('rekey', 'export', 'delete')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'waiting'
    CHECK (state IN ('waiting', 'matured', 'cancelled', 'used', 'expired')),
  cancel_reason text CHECK (cancel_reason IN ('ceremony', 'cell_locked')),
  ended_at timestamptz,
  start_notified_at timestamptz,
  due_notified_at timestamptz,
  -- The 3-day floor lives in the database as well as the configuration, so no code path or
  -- mistyped setting can store a shorter wait.
  CONSTRAINT exomem_tenant_lock_waits_floor CHECK (due_at - requested_at >= interval '72 hours'),
  -- A matured request can be used for as long again as it waited.
  CONSTRAINT exomem_tenant_lock_waits_window CHECK (closes_at - due_at = due_at - requested_at),
  CONSTRAINT exomem_tenant_lock_waits_cancel CHECK ((state = 'cancelled') = (cancel_reason IS NOT NULL)),
  CONSTRAINT exomem_tenant_lock_waits_ended CHECK ((state IN ('waiting', 'matured')) = (ended_at IS NULL))
);

-- One live request per tenant: a second start while one waits or has matured is refused.
CREATE UNIQUE INDEX exomem_tenant_lock_waits_live_idx
  ON exomem_tenant_lock_waits (tenant_id)
  WHERE state IN ('waiting', 'matured');

CREATE INDEX exomem_tenant_lock_waits_due_idx
  ON exomem_tenant_lock_waits (due_at)
  WHERE state = 'waiting';

CREATE INDEX exomem_tenant_lock_waits_closes_idx
  ON exomem_tenant_lock_waits (closes_at)
  WHERE state = 'matured';

-- The gateway's reply notice reads the tenant's newest notice by time whether or not Home
-- dismissed it, so it needs an index without the unseen filter.
CREATE INDEX exomem_tenant_lock_home_notices_tenant_idx
  ON exomem_tenant_lock_home_notices (tenant_id, occurred_at DESC);

-- A request's notices name its operation; the other changes, and rows stored before this column,
-- leave it null.
ALTER TABLE exomem_tenant_lock_home_notices
  ADD COLUMN operation text CHECK (operation IN ('rekey', 'export', 'delete'));
