/**
 * Account deletion tests using node:test module mocks.
 */

import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

type DeletionState = {
  auditRows: Array<{ userIdHash: Uint8Array; reason: string }>;
  cascadedUserIds: string[];
  paddleCancelCalled: boolean;
  paddleCancelOk: boolean;
  tombstoneFails: boolean;
  completedTombstones: string[];
  cancelled: string[];
  running: string[];
  found: string[] | null;
};

let state: DeletionState;

function setup(
  opts: {
    paddleCancelOk?: boolean;
    hasSubscription?: boolean;
    running?: string[];
    found?: string[] | null;
    tombstoneFails?: boolean;
  } = {}
) {
  state = {
    auditRows: [],
    cascadedUserIds: [],
    paddleCancelCalled: false,
    paddleCancelOk: opts.paddleCancelOk ?? true,
    tombstoneFails: opts.tombstoneFails ?? false,
    completedTombstones: [],
    cancelled: [],
    running: opts.running ?? (opts.hasSubscription ? ["sub_xx"] : []),
    found: opts.found === undefined ? [] : opts.found,
  };
  mock.module("../db", {
    namedExports: {
      insertAccountDeletionAudit: async (params: { userIdHash: Uint8Array; reason: string }) => {
        state.auditRows.push({
          userIdHash: params.userIdHash,
          reason: params.reason,
        });
      },
      deleteUserCascade: async (userId: string) => {
        state.cascadedUserIds.push(userId);
        return 1;
      },
      splitByOwner: async (_userId: string, found: Array<{ paddleSubscriptionId: string }>) => ({
        own: found.filter((s) => s.paddleSubscriptionId !== "sub_other"),
        unowned: found.filter((s) => s.paddleSubscriptionId === "sub_other"),
      }),
      getPaddleIdentities: async () => ({
        subscriptions: state.running,
        running: state.running,
        customers: [],
      }),
      enqueuePaddleCancellationTombstone: async (p: { paddleSubscriptionId: string }) => {
        if (state.tombstoneFails) throw new Error("tombstone write failed");
        return p.paddleSubscriptionId.replace("sub", "tombstone");
      },
      markPaddleCancellationAttempt: async (id: string, cancelled: boolean) => {
        if (cancelled) state.completedTombstones.push(id);
      },
    },
  });
  mock.module("../subscriptions", {
    namedExports: {
      findRunningSubscriptions: async () =>
        state.found && state.found.map((id) => ({ paddleSubscriptionId: id })),
      cancelPaddleSubscription: async (id: string) => {
        state.paddleCancelCalled = true;
        state.cancelled.push(id);
        return state.paddleCancelOk && id !== "sub_refused";
      },
    },
  });
}

afterEach(() => mock.reset());

describe("deleteAccount", () => {
  it("writes audit row with SHA-256(userId), then cascades and reports R2 prefix", async () => {
    setup();
    const { deleteAccount } = await import("../account-deletion");
    const userId = "00000000-0000-0000-0000-deadbeefcafe";
    const result = await deleteAccount(userId);

    assert.equal(state.auditRows.length, 1);
    const expected = new Uint8Array(createHash("sha256").update(userId, "utf8").digest());
    assert.equal(state.auditRows[0].userIdHash.length, 32);
    assert.equal(
      Buffer.from(state.auditRows[0].userIdHash).toString("hex"),
      Buffer.from(expected).toString("hex")
    );
    assert.equal(state.auditRows[0].reason, "user_request");
    assert.deepEqual(state.cascadedUserIds, [userId]);
    assert.equal(result.deleted, true);
    assert.equal(result.r2PrefixForPurge, `users/${userId}/`);
  });

  it("proceeds with cascade even if Paddle cancel fails", async () => {
    setup({ paddleCancelOk: false, hasSubscription: true });
    const { deleteAccount } = await import("../account-deletion");
    const result = await deleteAccount("user-pdfail");
    assert.equal(state.paddleCancelCalled, true);
    assert.equal(result.paddleCancelled, false);
    assert.deepEqual(state.completedTombstones, []);
    assert.equal(result.deleted, true);
    assert.deepEqual(state.cascadedUserIds, ["user-pdfail"]);
  });

  it("skips Paddle cancel when no active subscription", async () => {
    setup({ hasSubscription: false });
    const { deleteAccount } = await import("../account-deletion");
    const result = await deleteAccount("user-nosub");
    assert.equal(state.paddleCancelCalled, false);
    assert.equal(result.paddleCancelled, true); // "nothing to cancel" counts as success
    assert.equal(result.deleted, true);
  });

  it("marks a successful Paddle cancellation complete instead of leaving it to replay", async () => {
    setup({ hasSubscription: true });
    const { deleteAccount } = await import("../account-deletion");
    const result = await deleteAccount("user-cancelled");

    assert.equal(result.paddleCancelled, true);
    assert.deepEqual(state.completedTombstones, ["tombstone_xx"]);
  });

  it("cancels every running subscription, also one that only Paddle knows", async () => {
    setup({ running: ["sub_a", "sub_b"], found: ["sub_b", "sub_c", "sub_other"] });
    const { deleteAccount } = await import("../account-deletion");
    const result = await deleteAccount("user-three");
    assert.deepEqual(state.cancelled, ["sub_a", "sub_b", "sub_c"]);
    assert.deepEqual(state.completedTombstones, ["tombstone_a", "tombstone_b", "tombstone_c"]);
    assert.equal(result.paddleCancelled, true);
  });

  it("cancels the known ones when Paddle does not answer, and reports one it refused", async () => {
    setup({ running: ["sub_refused", "sub_b"], found: null });
    const { deleteAccount } = await import("../account-deletion");
    const result = await deleteAccount("user-silence");
    assert.deepEqual(state.cancelled, ["sub_refused", "sub_b"]);
    assert.deepEqual(state.completedTombstones, ["tombstone_b"], "the refused one stays open");
    assert.equal(result.paddleCancelled, false);
    assert.equal(result.deleted, true);
  });

  it("does not delete the account when the cancellation tombstone cannot be persisted", async () => {
    setup({ hasSubscription: true, tombstoneFails: true });
    const { deleteAccount } = await import("../account-deletion");

    await assert.rejects(deleteAccount("user-tombstone-failure"), /tombstone write failed/);
    assert.deepEqual(state.cascadedUserIds, []);
    assert.equal(state.paddleCancelCalled, false);
  });
});
