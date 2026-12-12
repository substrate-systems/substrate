-- Tenant-lock Home notices (make-cloud-cells-operator-resistant D3). Dark launch: nothing
-- reads or writes this table unless EXOMEM_TENANT_LOCK is on.

CREATE TABLE exomem_tenant_lock_home_notices (
  notice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  change text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  retry_at timestamptz,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz
);

CREATE INDEX exomem_tenant_lock_home_notices_unseen_idx
  ON exomem_tenant_lock_home_notices (tenant_id, occurred_at DESC)
  WHERE seen_at IS NULL;
