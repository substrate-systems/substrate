import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const migrationPath = resolve(process.cwd(), "migrations/0017_exomem_hosted_service.sql");
const accessUpgradePath = resolve(
  process.cwd(),
  "migrations/0018_exomem_access_browser_challenge.sql"
);
const exportLifecyclePath = resolve(process.cwd(), "migrations/0019_exomem_export_lifecycle.sql");
const paddleReconciliationPath = resolve(
  process.cwd(),
  "migrations/0020_exomem_paddle_reconciliation.sql"
);
const paddleProvenancePath = resolve(
  process.cwd(),
  "migrations/0021_exomem_paddle_provider_provenance.sql"
);
const exportIntentPath = resolve(process.cwd(), "migrations/0022_exomem_export_request_intent.sql");
const legacyCapacityPath = resolve(
  process.cwd(),
  "migrations/0030_exomem_capacity_legacy_mode.sql"
);
const provisionerWireProtocolPath = resolve(
  process.cwd(),
  "migrations/0045_exomem_provisioner_v2_runtime_identity.sql"
);
const provisionerCandidateAttachmentPath = resolve(
  process.cwd(),
  "migrations/0047_exomem_v2_candidate_attachment.sql"
);
const hostedCellRollforwardPath = resolve(
  process.cwd(),
  "migrations/0050_exomem_hosted_cell_rollforward.sql"
);

function migration(): string {
  return readFileSync(migrationPath, "utf8");
}

describe("Exomem hosted migration contract", () => {
  it("creates every product-scoped foundation table", () => {
    const sql = migration();
    for (const table of [
      "exomem_tenants",
      "exomem_cells",
      "exomem_entitlements",
      "exomem_sessions",
      "exomem_access_tokens",
      "exomem_invites",
      "exomem_lifecycle_operations",
      "exomem_transfer_grants",
      "exomem_exports",
      "exomem_paddle_events",
      "exomem_audit_events",
    ]) {
      assert.match(sql, new RegExp(`CREATE TABLE ${table}\\s*\\(`));
    }
  });

  it("enforces one owner, one bound cell, single-use digests, and leased idempotency", () => {
    const sql = migration();
    assert.match(sql, /owner_user_id uuid NOT NULL UNIQUE/i);
    assert.match(sql, /bound_cell_id uuid/i);
    assert.match(
      sql,
      /FOREIGN KEY \(id, bound_cell_id\)[\s\S]*REFERENCES exomem_cells \(tenant_id, id\)/i
    );
    assert.match(
      sql,
      /CREATE UNIQUE INDEX exomem_cells_one_bound_per_tenant_idx[\s\S]*WHERE routing_state = 'bound'/i
    );
    assert.match(sql, /token_digest bytea NOT NULL UNIQUE/i);
    assert.match(sql, /browser_challenge_digest bytea/i);
    assert.match(sql, /octet_length\(browser_challenge_digest\) = 32/i);
    assert.match(sql, /session_digest bytea NOT NULL UNIQUE/i);
    assert.match(sql, /CHECK \(octet_length\(token_digest\) = 32\)/i);
    assert.match(sql, /UNIQUE \(tenant_id, operation_type, idempotency_key\)/i);
    assert.match(sql, /lease_expires_at timestamptz/i);
    assert.match(sql, /next_attempt_at timestamptz/i);
  });

  it("allows an unbound restoring candidate beside the bound active cell", () => {
    const sql = migration();
    assert.match(
      sql,
      /routing_state text NOT NULL DEFAULT 'unbound'[\s\S]*CHECK \(routing_state IN \('unbound', 'bound', 'retiring'\)\)/i
    );
    assert.match(sql, /'restoring'/i);
    assert.doesNotMatch(
      sql,
      /CREATE UNIQUE INDEX exomem_cells_one_bound_per_tenant_idx[\s\S]{0,160}restoring/i
    );
    assert.match(sql, /WHERE routing_state = 'bound'/i);
  });

  it("stays compatible with the repository's semicolon splitter", () => {
    const sql = migration();
    assert.doesNotMatch(sql, /DO\s+\$\$/i);
    assert.doesNotMatch(sql, /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION/i);
  });

  it("upgrades databases that applied the pre-challenge draft migration", () => {
    const sql = readFileSync(accessUpgradePath, "utf8");
    assert.match(sql, /ADD COLUMN IF NOT EXISTS browser_challenge_digest bytea/i);
    assert.match(sql, /LEGACY_MAGIC_LINK_REVOKED/i);
    assert.match(sql, /secret_ciphertext = NULL/i);
    assert.match(sql, /ADD CONSTRAINT exomem_access_tokens_browser_challenge_check/i);
  });

  it("retains ignored Paddle receipts as a distinct terminal audit disposition", () => {
    assert.match(migration(), /disposition IN \([^)]*'ignored'[^)]*\)/i);
  });

  it("persists exact export request expiry and contact intent across retries", () => {
    const sql = readFileSync(exportIntentPath, "utf8");
    assert.match(sql, /ADD COLUMN export_expires_at timestamptz/i);
    assert.match(sql, /ADD COLUMN export_request_started boolean NOT NULL DEFAULT false/i);
    assert.match(sql, /export_request_started[\s\S]*export_expires_at IS NOT NULL/i);
    assert.match(sql, /operation_type = 'export'/i);
  });

  it("stores only encrypted verified export references and product-scoped deletion state", () => {
    const sql = migration();
    assert.match(sql, /storage_reference_ciphertext jsonb/i);
    assert.match(sql, /storage_reference_digest bytea NOT NULL UNIQUE/i);
    assert.match(sql, /integrity_verified boolean NOT NULL CHECK \(integrity_verified\)/i);
    assert.match(sql, /encryption_scheme = 'envelope-aes-256-gcm'/i);
    assert.match(sql, /input_reference_ciphertext jsonb/i);
    assert.match(sql, /input_archive_sha256 text/i);
    assert.match(sql, /input_manifest_sha256 text/i);
    assert.match(sql, /input_source_cell_id uuid/i);
    assert.match(sql, /input_destroyed_at timestamptz/i);
    assert.match(sql, /fence_generation bigint NOT NULL DEFAULT 1/i);
    assert.match(sql, /fence_generation bigint NOT NULL CHECK \(fence_generation > 0\)/i);
    assert.match(
      sql,
      /purpose text NOT NULL CHECK \(purpose IN \('magic_link', 'deletion_confirmation'\)\)/i
    );
    assert.match(sql, /CREATE TABLE exomem_access_delivery_outbox/i);
    assert.match(sql, /CREATE TABLE exomem_rate_limit_buckets/i);
    assert.match(sql, /secret_ciphertext jsonb/i);
    assert.match(sql, /lease_owner uuid/i);
    assert.match(sql, /lease_expires_at timestamptz/i);
    assert.match(sql, /UNIQUE REFERENCES exomem_access_tokens\(id\) ON DELETE CASCADE/i);
  });

  it("adds tenant-scoped restore pins and proof-gated export tombstones", () => {
    const sql = readFileSync(exportLifecyclePath, "utf8");
    assert.match(sql, /UPDATE exomem_lifecycle_operations AS operation[\s\S]*input_export_id/i);
    assert.match(sql, /operation\.input_reference_digest = export_row\.storage_reference_digest/i);
    assert.match(sql, /exomem_lifecycle_active_restore_export_pin_check/i);
    assert.match(sql, /FOREIGN KEY \(tenant_id, input_export_id\)/i);
    assert.match(sql, /REFERENCES exomem_exports\(tenant_id, id\)/i);
    assert.match(sql, /export_release_reference_ciphertext jsonb/i);
    assert.match(sql, /gc_lease_owner text/i);
    assert.match(sql, /gc_next_attempt_at timestamptz/i);
    assert.match(sql, /state = 'deleted'[\s\S]*storage_reference_digest IS NULL/i);
    assert.match(sql, /provider_deleted_at IS NOT NULL/i);
    assert.match(sql, /provider_deleted_at = export_row\.deleted_at/i);
  });

  it("adds durable scheduling, leasing, and bounded retry state for Paddle reconciliation", () => {
    const sql = readFileSync(paddleReconciliationPath, "utf8");
    for (const column of [
      "provider_reconcile_after",
      "provider_reconciled_at",
      "provider_reconcile_lease_owner",
      "provider_reconcile_lease_expires_at",
      "provider_reconcile_attempts",
      "provider_reconcile_error_code",
    ]) {
      assert.match(sql, new RegExp(`ADD COLUMN ${column}`, "i"));
    }
    assert.match(sql, /provider_reconcile_attempts >= 0/i);
    assert.match(
      sql,
      /\(provider_reconcile_lease_owner IS NULL\)\s*=\s*\(provider_reconcile_lease_expires_at IS NULL\)/i
    );
    assert.match(sql, /exomem_entitlements_provider_reconcile_ready_idx/i);
    assert.match(sql, /WHERE source = 'paddle'/i);
    assert.match(sql, /provider_subscription_ref IS NOT NULL/i);
    assert.match(sql, /source_state <> 'cancelled'/i);
    assert.doesNotMatch(sql, /DO\s+\$\$/i);
    assert.doesNotMatch(sql, /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION/i);
  });

  it("adds receipt-backed Paddle environment provenance without guessing ambiguous legacy rows", () => {
    const sql = readFileSync(paddleProvenancePath, "utf8");
    assert.match(sql, /ADD COLUMN provider_environment text/i);
    assert.match(sql, /provider_environment IN \('sandbox', 'production'\)/i);
    assert.match(sql, /UPDATE exomem_entitlements AS entitlement[\s\S]*exomem_paddle_events/i);
    assert.match(sql, /COUNT\s*\(\s*DISTINCT\s+(?:receipt\.)?environment\s*\)\s*=\s*1/i);
    assert.match(sql, /CASE[\s\S]*'live'[\s\S]*'production'/i);
    assert.match(sql, /ADD COLUMN provider_provenance_unresolved_fingerprint text/i);
    assert.match(sql, /exomem_entitlements_provider_reference_provenance_check[\s\S]*NOT VALID/i);
    assert.match(sql, /provider_transaction_ref IS NULL[\s\S]*source\s*=\s*'paddle'/i);
    assert.match(sql, /provider_provenance_unresolved_fingerprint[\s\S]*provider_customer_ref/i);
    assert.match(
      sql,
      /source\s*=\s*'paddle'[\s\S]*provider_environment IS NOT NULL[\s\S]*provider_environment IN/i
    );

    for (const reference of ["customer", "subscription", "transaction"]) {
      assert.match(
        sql,
        new RegExp(
          `CREATE UNIQUE INDEX exomem_entitlements_provider_${reference}_environment_idx[\\s\\S]*\\(provider_environment, provider_${reference}_ref\\)[\\s\\S]*WHERE[^;]*provider_${reference}_ref IS NOT NULL`,
          "i"
        )
      );
    }
    assert.doesNotMatch(sql, /DO\s+\$\$/i);
    assert.doesNotMatch(sql, /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION/i);
  });

  it("adds the tenant lock's marker, mapping function and challenge/key tables", () => {
    const sql = readFileSync(
      resolve(process.cwd(), "migrations/0117_exomem_tenant_lock_core.sql"),
      "utf8"
    );
    assert.match(
      sql,
      /ADD COLUMN rekey_new_cell_id text REFERENCES exomem_cloud_cells\(cell_id\)[\s\S]*DEFERRABLE INITIALLY DEFERRED/i
    );
    assert.match(sql, /ADD COLUMN rekey_prior_state text/i);
    assert.match(sql, /ADD COLUMN rekey_retry_at timestamptz/i);
    assert.match(
      sql,
      /CREATE UNIQUE INDEX exomem_cloud_cells_tenant_active_idx[\s\S]*rekey_new_cell_id IS NULL/i
    );
    assert.match(
      sql,
      /CREATE UNIQUE INDEX exomem_cloud_cells_tenant_rekey_idx[\s\S]*rekey_new_cell_id IS NOT NULL/i
    );
    assert.match(sql, /CREATE FUNCTION exomem_cloud_active_cell_id\(p_tenant_id uuid\)/i);
    assert.match(sql, /ORDER BY \(cell\.rekey_new_cell_id IS NOT NULL\) DESC, cell\.cell_id/i);
    assert.match(sql, /CREATE TABLE exomem_tenant_lock_keys/i);
    assert.match(sql, /CREATE TABLE exomem_tenant_lock_challenges/i);
    assert.match(sql, /operation text NOT NULL/i);
    assert.match(sql, /argument_hash bytea NOT NULL CHECK \(octet_length\(argument_hash\) = 32\)/i);
  });

  it("adds tenant-lock wrap, password-budget and readiness storage", () => {
    const sql = readFileSync(
      resolve(process.cwd(), "migrations/0118_exomem_tenant_lock_wraps.sql"),
      "utf8"
    );
    assert.match(sql, /ADD COLUMN root_key_version integer/i);
    assert.match(
      sql,
      /ADD COLUMN key_check_value bytea CHECK \(octet_length\(key_check_value\) = 16\)/i
    );
    assert.match(sql, /ADD COLUMN warning_acknowledged_at timestamptz/i);
    assert.match(sql, /ADD COLUMN saved_code_confirmed_at timestamptz/i);
    assert.match(sql, /UNIQUE \(cell_id, tenant_id\)/i);
    assert.match(sql, /CREATE TABLE exomem_tenant_lock_wraps/i);
    assert.match(sql, /method IN \('prf_passkey', 'password', 'recovery_code', 'contact_code'\)/i);
    assert.match(sql, /octet_length\(ciphertext\) = 61 AND get_byte\(ciphertext, 0\) = 1/i);
    assert.match(
      sql,
      /CREATE UNIQUE INDEX exomem_tenant_lock_wraps_password_idx[\s\S]*WHERE method = 'password'/i
    );
    assert.match(sql, /CREATE TABLE exomem_tenant_lock_password_failures/i);
    assert.match(sql, /tenant_id uuid PRIMARY KEY REFERENCES exomem_tenants\(id\)/i);
    assert.match(sql, /'tenant_lock_notice'/i);
  });

  it("adds tenant-lock Home notices without fixing their vocabulary in SQL", () => {
    const sql = readFileSync(
      resolve(process.cwd(), "migrations/0119_exomem_tenant_lock_home_notices.sql"),
      "utf8"
    );
    assert.match(sql, /CREATE TABLE exomem_tenant_lock_home_notices/i);
    assert.match(sql, /tenant_id uuid NOT NULL REFERENCES exomem_tenants\(id\) ON DELETE CASCADE/i);
    assert.match(sql, /change text NOT NULL/i);
    assert.match(sql, /dedupe_key text NOT NULL UNIQUE/i);
    assert.match(sql, /retry_at timestamptz/i);
    assert.match(sql, /seen_at timestamptz/i);
    assert.match(
      sql,
      /CREATE INDEX exomem_tenant_lock_home_notices_unseen_idx[\s\S]*\(tenant_id, occurred_at DESC\)[\s\S]*WHERE seen_at IS NULL/i
    );
    assert.doesNotMatch(sql, /change text NOT NULL CHECK/i);
  });

  it("requires an explicit marker before admitting legacy unmetered capacity", () => {
    const sql = readFileSync(legacyCapacityPath, "utf8");
    assert.match(sql, /ADD COLUMN legacy_unmetered boolean NOT NULL DEFAULT false/i);
  });

  it("widens the v1 protocol base to v2 without duplicating the base column or immutable trigger", () => {
    const sql = readFileSync(provisionerWireProtocolPath, "utf8");

    assert.match(
      sql,
      /DROP CONSTRAINT exomem_lifecycle_operations_provisioner_wire_protocol_check/i
    );
    assert.match(
      sql,
      /ADD CONSTRAINT exomem_lifecycle_operations_provisioner_wire_protocol_check[\s\S]*provisioner_wire_protocol IN \(\s*'exomem-cell-provisioner\.v1',\s*'exomem-cell-provisioner\.v2'\s*\)/i
    );
    assert.match(sql, /provisioner_wire_protocol <> 'exomem-cell-provisioner\.v2'/i);
    assert.match(sql, /operation_type = 'delete'/i);
    assert.match(sql, /cell_id IS NULL/i);
    assert.match(
      sql,
      /CREATE OR REPLACE FUNCTION exomem_lifecycle_provisioner_wire_protocol_is_immutable/i
    );
    assert.doesNotMatch(sql, /ADD COLUMN provisioner_wire_protocol/i);
    assert.doesNotMatch(sql, /ALTER COLUMN provisioner_wire_protocol/i);
    assert.doesNotMatch(
      sql,
      /CREATE TRIGGER exomem_lifecycle_provisioner_wire_protocol_immutable/i
    );
    assert.doesNotMatch(sql, /exomem_lifecycle_target_required_for_new_operation/i);
    assert.doesNotMatch(sql, /ADD COLUMN target_/i);
    assert.doesNotMatch(sql, /ADD COLUMN observed_/i);
    assert.doesNotMatch(sql, /INSERT INTO|DELETE FROM/i);
    assert.doesNotMatch(
      sql,
      /(?:UPDATE|INSERT INTO|DELETE FROM)\s+exomem_(?:agent_contract_candidates|agent_contract_rollout_assignments|oauth|cells)/i
    );
  });

  it("permits only one leased same-tenant v2 candidate attachment before provider work", () => {
    const sql = readFileSync(provisionerCandidateAttachmentPath, "utf8");

    assert.match(
      sql,
      /CREATE OR REPLACE FUNCTION exomem_lifecycle_provisioner_wire_protocol_is_immutable/i
    );
    assert.match(sql, /OLD\.operation_type IN \('provision', 'restore'\)/i);
    assert.match(sql, /OLD\.state = 'running'/i);
    assert.match(sql, /OLD\.checkpoint = 'created'/i);
    assert.match(sql, /OLD\.lease_expires_at > now\(\)/i);
    assert.match(sql, /OLD\.cell_id IS NULL/i);
    assert.match(sql, /NEW\.cell_id IS NOT NULL/i);
    assert.match(sql, /candidate\.tenant_id = tenant\.id/i);
    assert.match(sql, /candidate\.routing_state = 'unbound'/i);
    assert.match(sql, /candidate\.release_version = NEW\.target_source_release/i);
    assert.match(sql, /candidate\.protocol_version = NEW\.target_protocol_version/i);
    assert.match(sql, /candidate\.provider_ref IS NULL/i);
    assert.match(sql, /candidate\.service_credential_ciphertext IS NOT NULL/i);
    assert.match(sql, /octet_length\(candidate\.service_credential_digest\) = 32/i);
    assert.match(sql, /candidate\.created_at = transaction_timestamp\(\)/i);
    assert.match(sql, /candidate\.updated_at = transaction_timestamp\(\)/i);
    assert.match(sql, /other_operation\.cell_id = candidate\.id/i);
    assert.match(sql, /tenant\.fence_generation = NEW\.fence_generation/i);
    assert.match(sql, /COALESCE\(OLD\.expected_previous_cell_id, tenant\.bound_cell_id\)/i);
    assert.doesNotMatch(sql, /ALTER TABLE|ADD COLUMN|DROP COLUMN/i);
    assert.doesNotMatch(sql, /(?:UPDATE|INSERT INTO|DELETE FROM)\s+exomem_/i);
  });

  it("adds only an exact assigned v2 rollforward operation shape", () => {
    const sql = readFileSync(hostedCellRollforwardPath, "utf8");

    assert.match(sql, /DROP CONSTRAINT exomem_lifecycle_operations_operation_type_check/i);
    assert.match(sql, /operation_type IN \([\s\S]*'rollforward'[\s\S]*\)/i);
    assert.match(sql, /operation_type <> 'rollforward'/i);
    assert.match(sql, /provisioner_wire_protocol = 'exomem-cell-provisioner\.v2'/i);
    assert.match(sql, /cell_id IS NOT NULL/i);
    assert.match(sql, /expected_previous_cell_id IS NULL/i);
    assert.match(sql, /target_candidate_id IS NOT NULL/i);
    assert.match(sql, /target_assignment_id IS NOT NULL/i);
    assert.match(sql, /target_assignment_generation > 0/i);
    assert.match(sql, /DROP INDEX exomem_agent_contract_rollout_assignments_one_current_idx/i);
    assert.match(
      sql,
      /CREATE UNIQUE INDEX exomem_agent_contract_rollout_assignments_one_preparing_idx[\s\S]*WHERE state = 'preparing'/i
    );
    assert.match(
      sql,
      /CREATE UNIQUE INDEX exomem_agent_contract_rollout_assignments_one_active_idx[\s\S]*WHERE state = 'active'/i
    );
    assert.doesNotMatch(sql, /INSERT INTO|UPDATE\s+exomem_|DELETE FROM/i);
  });
});
