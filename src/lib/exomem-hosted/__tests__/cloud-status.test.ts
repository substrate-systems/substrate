import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapCloudCellToCopies, mapCloudCellToLifecycleStatus } from "../cloud-status";

// Item 6 / task 3.7: the pure entitlement+cell -> LifecycleStatus mapping
// that /api/exomem/status's Cloud branch relies on. This is new logic (no
// prior hosted behaviour to regress), so it is asserted directly against the
// table D1/D4 specify rather than red-first against an existing caller --
// the route-level wiring test (status/__tests__/route.test.ts) is the
// red-first check that the route actually reaches this function.
function row(overrides: Partial<Parameters<typeof mapCloudCellToLifecycleStatus>[0]> = {}) {
  return {
    desired_state: "running" as const,
    observed_state: "running" as const,
    ready: true,
    last_error_code: null,
    source_state: "active",
    ...overrides,
  };
}

describe("mapCloudCellToLifecycleStatus", () => {
  it("reports preparing, retryable, when no cell row exists", () => {
    assert.deepEqual(mapCloudCellToLifecycleStatus(undefined), {
      state: "preparing",
      code: "TENANT_PREPARING",
      retryable: true,
    });
  });

  it("reports deleted for a deleted cell regardless of anything else", () => {
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(row({ desired_state: "deleted", source_state: "cancelled" })),
      { state: "deleted", code: "EXOMEM_DELETED", retryable: false }
    );
  });

  it("reports awaiting_payment for an unpaid invite's stopped cell", () => {
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(
        row({ desired_state: "stopped", observed_state: null, ready: false, source_state: "awaiting_checkout" })
      ),
      { state: "awaiting_payment", code: "PAYMENT_REQUIRED", retryable: false }
    );
  });

  it("reports awaiting_payment once checkout has started, not suspended", () => {
    // Starting checkout moves the entitlement to `checkout_pending`. Home showed
    // that owner "Your Exomem is paused" and no way to finish paying.
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(
        row({ desired_state: "stopped", observed_state: null, ready: false, source_state: "checkout_pending" })
      ),
      { state: "awaiting_payment", code: "PAYMENT_REQUIRED", retryable: false }
    );
  });

  it("reports suspended for a stopped cell that is not awaiting checkout", () => {
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(
        row({ desired_state: "stopped", observed_state: "stopped", ready: false, source_state: "paused" })
      ),
      { state: "suspended", code: "EXOMEM_SUSPENDED", retryable: false }
    );
  });

  it("reports ready when observed state matches desired state and the cell is ready", () => {
    assert.deepEqual(mapCloudCellToLifecycleStatus(row()), {
      state: "ready",
      code: "CELL_READY",
      retryable: false,
    });
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(
        row({ desired_state: "read_only", observed_state: "read_only", source_state: "cancelled" })
      ),
      { state: "ready", code: "CELL_READY", retryable: false }
    );
  });

  it("reports preparing while the cell has not yet been observed at all, or is still coming up", () => {
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(row({ observed_state: null, ready: false })),
      { state: "preparing", code: "CELL_PREPARING", retryable: true }
    );
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(row({ observed_state: "provisioning", ready: false })),
      { state: "preparing", code: "CELL_PREPARING", retryable: true }
    );
  });

  // Once an export's hold ends, the same cell is provisioning again: its owner had a memory,
  // and "Setting up your Evermatter" would read as if it were gone.
  it("reports a cell that has served before as returning, never as a new one", () => {
    for (const observed_state of [null, "pending", "provisioning"] as const)
      assert.deepEqual(
        mapCloudCellToLifecycleStatus(row({ observed_state, ready: false, has_served: true })),
        { state: "degraded", code: "CELL_RETURNING", retryable: true }
      );
  });

  it("reports degraded, never leaking the cellctl error code, when the cell has failed", () => {
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(
        row({ observed_state: "failed", ready: false, last_error_code: "CELLCTL_INTERNAL_SENTINEL" })
      ),
      { state: "degraded", code: "CELL_NOT_READY", retryable: true }
    );
  });

  it("reports degraded for any other observed/desired mismatch", () => {
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(row({ observed_state: "deleting", ready: false })),
      { state: "degraded", code: "CELL_NOT_READY", retryable: true }
    );
  });

  it("reports a cell still stopped right after a payment as starting, not as a fault", () => {
    const stopped = { observed_state: "stopped", ready: false } as const;
    assert.deepEqual(mapCloudCellToLifecycleStatus(row({ ...stopped, has_served: false })), {
      state: "preparing",
      code: "CELL_PREPARING",
      retryable: true,
    });
    assert.deepEqual(mapCloudCellToLifecycleStatus(row({ ...stopped, has_served: true })), {
      state: "degraded",
      code: "CELL_RETURNING",
      retryable: true,
    });
    assert.deepEqual(
      mapCloudCellToLifecycleStatus(row({ ...stopped, last_error_code: "INIT_REFUSED" })),
      { state: "degraded", code: "CELL_NOT_READY", retryable: true }
    );
  });

  // An export holds a serving cell stopped on purpose; Home must not call that a fault.
  it("reports a cell stopped by its export hold as paused for the export", () => {
    for (const observed_state of ["stopping", "stopped"] as const) {
      assert.deepEqual(
        mapCloudCellToLifecycleStatus(row({ observed_state, ready: false, hold_kind: "export" })),
        { state: "degraded", code: "CELL_PAUSED_FOR_EXPORT", retryable: true }
      );
    }
  });

  // A backup or upgrade stops a serving cell for a few minutes, and cellctl
  // reports `stopping` once more after it releases any hold. Neither is a fault.
  it("reports a cell under any other hold, or stopping after one, as paused for the hold", () => {
    for (const held of [
      { observed_state: "stopping", hold_kind: "backup" },
      { observed_state: "stopped", hold_kind: "upgrade" },
      { observed_state: "stopping", hold_kind: null },
    ] as const) {
      assert.deepEqual(
        mapCloudCellToLifecycleStatus(row({ ...held, ready: false })),
        { state: "degraded", code: "CELL_PAUSED_FOR_HOLD", retryable: true }
      );
    }
  });
});

// Exomem make-cloud-cells-operator-resistant task 1.5: what the owner status says about a deleted
// cell's platform copies. cellctl's keys_expire_at is only a forecast; the copies have expired once
// it has passed and cellctl's listings found the backup prefix and the node-local snapshots clear.
describe("mapCloudCellToCopies", () => {
  const sources = [
    { kind: "control_database", source: "control-db-backups", retention_seconds: 2_851_200 },
    { kind: "cluster_datastore", source: "datastore-snapshots", retention_seconds: 2_851_200 },
    { kind: "object_versions", source: "cell-data", retention_seconds: 2_851_200 },
  ];
  const deleted = {
    last_live_key_destroyed_at: new Date("2026-12-01T00:00:00Z"),
    key_retention_sources: sources,
    keys_expire_at: new Date("2027-01-03T00:00:00Z"),
    backup_absent_at: new Date("2026-12-20T00:00:00Z"),
    node_snapshots_cleared_at: new Date("2026-12-02T00:00:00Z"),
  };

  it("says nothing about expiry while the cell's keys are still live", () => {
    assert.equal(
      mapCloudCellToCopies({ ...deleted, last_live_key_destroyed_at: null, keys_expire_at: null }, new Date()),
      null
    );
  });

  it("reports the copies expired once the date has passed and both listings came back empty", () => {
    assert.deepEqual(mapCloudCellToCopies(deleted, new Date("2027-01-03T00:00:01Z")), {
      state: "expired",
      expired_at: "2027-01-03T00:00:00.000Z",
    });
  });

  it("dates the expiry by the listing that came back empty last, when that was after the forecast date", () => {
    // Pending on 5 January with a backup version still listed, so expiry cannot be dated 3 January.
    assert.deepEqual(
      mapCloudCellToCopies(
        { ...deleted, backup_absent_at: new Date("2027-01-10T00:00:00Z") },
        new Date("2027-01-11T00:00:00Z")
      ),
      { state: "expired", expired_at: "2027-01-10T00:00:00.000Z" }
    );
  });

  it("keeps the forecast before the date, even when both listings already came back empty", () => {
    assert.deepEqual(mapCloudCellToCopies(deleted, new Date("2027-01-02T23:59:59Z")), {
      state: "pending",
      expire_at: "2027-01-03T00:00:00.000Z",
      may_remain_in: ["cluster_datastore", "control_database", "object_versions"],
    });
  });

  it("names only the backup store when the date has passed but a backup version remains", () => {
    assert.deepEqual(
      mapCloudCellToCopies({ ...deleted, backup_absent_at: null }, new Date("2027-01-04T00:00:00Z")),
      { state: "pending", expire_at: "2027-01-03T00:00:00.000Z", may_remain_in: ["object_versions"] }
    );
  });

  it("reports an unknown date, never expired, while cellctl has no date", () => {
    assert.deepEqual(
      mapCloudCellToCopies({ ...deleted, keys_expire_at: null }, new Date("2030-01-01T00:00:00Z")),
      {
        state: "pending",
        expire_at: null,
        may_remain_in: ["cluster_datastore", "control_database", "object_versions"],
      }
    );
  });
});
