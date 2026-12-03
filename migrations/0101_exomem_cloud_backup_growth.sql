-- A claimed UUID can never open another window. Keep only the identity for old runs.
CREATE TABLE exomem_cloud_backup_growth_runs (
  run_id uuid PRIMARY KEY
);

-- The singleton fences writers and holds the last accepted receipt across a successor's scan.
CREATE TABLE exomem_cloud_backup_growth_window (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  run_id uuid REFERENCES exomem_cloud_backup_growth_runs (run_id),
  opened_at timestamptz,
  accepted_run_id uuid REFERENCES exomem_cloud_backup_growth_runs (run_id),
  accepted_at timestamptz,
  accepted_batch_count integer,
  scan_complete boolean,
  scan_has_gaps boolean NOT NULL DEFAULT false,
  resume_after text CHECK (resume_after ~ '^[a-z2-7]{16}$'),
  accepted_observed_through timestamptz,
  crossed_count integer
);

INSERT INTO exomem_cloud_backup_growth_window DEFAULT VALUES;

-- A report updates operator state only after its complete set of batches arrives.
CREATE TABLE exomem_cloud_backup_growth_batches (
  ordinal integer PRIMARY KEY CHECK (ordinal > 0),
  observations jsonb NOT NULL CHECK (jsonb_typeof(observations) = 'array')
);

CREATE TABLE exomem_cloud_backup_growth_state (
  cell_id text COLLATE "C" PRIMARY KEY CHECK (cell_id ~ '^[a-z2-7]{16}$'),
  retained_bytes bigint NOT NULL CHECK (retained_bytes >= 0),
  ceiling_bytes bigint NOT NULL CHECK (ceiling_bytes > 0),
  observed_from timestamptz NOT NULL,
  observed_through timestamptz NOT NULL CHECK (observed_through >= observed_from),
  active boolean NOT NULL CHECK (active = (retained_bytes > ceiling_bytes))
);

CREATE INDEX exomem_cloud_backup_growth_active
  ON exomem_cloud_backup_growth_state (cell_id) WHERE active;

-- Later observations can replace state before an alert is delivered. Keep each alert's crossing evidence.
CREATE TABLE exomem_cloud_backup_growth_crossings (
  run_id uuid NOT NULL REFERENCES exomem_cloud_backup_growth_runs (run_id),
  cell_id text COLLATE "C" NOT NULL,
  retained_bytes bigint NOT NULL CHECK (retained_bytes > ceiling_bytes),
  ceiling_bytes bigint NOT NULL CHECK (ceiling_bytes > 0),
  observed_from timestamptz NOT NULL,
  observed_through timestamptz NOT NULL CHECK (observed_through >= observed_from),
  PRIMARY KEY (run_id, cell_id)
);
