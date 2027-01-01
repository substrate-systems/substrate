import assert from "node:assert/strict";
import { randomBytes, randomUUID, sign } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { Secret, TOTP } from "otpauth";
import { NextRequest } from "next/server";
import { POST as exomemExportsPost } from "../../../app/api/exomem/cloud/exports/route";
import { POST as evermatterExportsPost } from "../../../app/api/evermatter/cloud/exports/route";
import { POST as deletionConfirmPost } from "../../../app/api/exomem/deletion/confirm/route";
import { POST as waitPost } from "../../../app/api/exomem/cloud/lock/wait/route";
import { POST as waitCancelPost } from "../../../app/api/exomem/cloud/lock/wait/cancel/route";
import { GET as factorsGet } from "../../../app/api/exomem/access/factors/route";
import {
  DELETE as appDelete,
  POST as appEnrolPost,
} from "../../../app/api/exomem/access/factors/app/route";
import { POST as appConfirmPost } from "../../../app/api/exomem/access/factors/app/confirm/route";
import { DELETE as passkeyDelete } from "../../../app/api/exomem/access/factors/passkeys/[id]/route";
import {
  ceremonyArgumentHash,
  ceremonyProofMessage,
  keysSideRecords,
  type CeremonyArguments,
  type CeremonyProof,
} from "../ceremony-proof";
import { reconcileCloudCellDesiredState } from "../cloud-lifecycle";
import { changeCodeKeysFromHome } from "../code-keys";
import { findCloudOAuthAccessToken } from "../cloud-oauth";
import { createDeletionConfirmationToken, withExomemTransaction } from "../db";
import { confirmDeletion } from "../deletion";
import { drainExomemEmailOutbox } from "../email-outbox";
import { digestSecret, generateExternalToken } from "../security";
import { revokePasskey } from "../sign-in-factors";
import { registerTenantLockCeremonyKey } from "../tenant-lock";
import { listTenantLockHomeNotices } from "../tenant-lock-notices";
import { lockStatus, unlockCodeWrap } from "../tenant-lock-unlock";
import {
  authorizeLockedCellOperation,
  cancelTenantLockWait,
  readTenantLockHomeWait,
  startTenantLockWait,
  sweepTenantLockWaits,
  type TenantLockWaitOperation,
} from "../tenant-lock-waits";
import {
  createLockTestContext,
  LOCK_TEST_IDS,
  lockCiphertext,
  totpTestCode,
  type LockTestContext,
} from "./tenant-lock-test-fixtures";
import { SoftwarePasskey } from "./software-passkey";

// Task 5.14's notified wait and task 5.12's export and deletion gates against real PostgreSQL:
// the start and use factors, the notices on each channel, cancellation by a ceremony, the
// time window kept by SQL backdating, and the switch-off paths that must not change.

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const RESOURCE = "https://cloud.example.test/mcp/v1";
process.env.EXOMEM_CLOUD_MCP_URL = RESOURCE;
process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp/v1";
process.env.EXOMEM_CLOUD_EXPORTS_ENABLED = "true";

const { tenant: TENANT, session: SESSION, cell: CELL } = LOCK_TEST_IDS;
const IMAGE = `registry.example.test/exomem@sha256:${"a".repeat(64)}`;

describe(
  "tenant lock wait and locked-cell gates against real PostgreSQL",
  { skip: !DATABASE_URL },
  () => {
    let ctx: LockTestContext;

    before(async () => {
      ctx = await createLockTestContext(
        DATABASE_URL!,
        `tenant_lock_waits_${randomUUID().replaceAll("-", "")}`
      );
    });
    beforeEach(async () => {
      process.env.EXOMEM_TENANT_LOCK = "true";
      delete process.env.EXOMEM_TENANT_LOCK_WAIT_HOURS;
      delete process.env.EXOMEM_TENANT_LOCK_NOTICE_HOURS;
      await ctx.reset();
      await ctx.pool.query(
        "UPDATE exomem_cloud_cells SET observed_image = $2, encrypted_exports_enrolled_at = now() WHERE cell_id = $1",
        [CELL, IMAGE]
      );
    });
    after(async () => {
      process.env.EXOMEM_TENANT_LOCK = "true";
      await ctx.close();
    });

    async function lockTheCell() {
      await ctx.insertCeremonyKey();
      await ctx.enableDirectly();
    }

    /** What any owner session may do before the lock is on: register a ceremony key, unchecked. */
    async function registerCeremonyKeyUnlocked() {
      const args = {
        publicKey: ctx.ceremonyPublicKey,
        keyCheckValue: randomBytes(16).toString("hex"),
        rootKeyVersion: 1,
      };
      const issued = await ctx.issue("registerCeremonyKey", args);
      await registerTenantLockCeremonyKey(ctx.actor, {
        cellId: CELL,
        ...args,
        warningAcknowledged: true,
        proof: ctx.proofFor({ op: "registerCeremonyKey", args, challenge: issued.challenge }),
      });
    }

    async function holdPasskey() {
      const passkey = new SoftwarePasskey("app.example.test", "https://app.example.test");
      await ctx.insertPasskey(passkey);
      return passkey;
    }

    /** What Home's passkey or authenticator-app check records on the session. */
    async function passFactorCheck() {
      await ctx.pool.query("UPDATE exomem_sessions SET factor_checked_at = now() WHERE id = $1", [
        SESSION,
      ]);
    }

    async function startWait(operation: TenantLockWaitOperation) {
      await ctx.insertEmailCheck();
      return startTenantLockWait(ctx.actor, { operation });
    }

    /**
     * Moves a wait's clock so its due time lies `hoursPastDue` in the past (negative: ahead). The
     * wait and its use window keep the lengths the start stored.
     */
    async function shiftWait(waitId: string, hoursPastDue: number) {
      await ctx.pool.query(
        `UPDATE exomem_tenant_lock_waits
       SET requested_at = now() - make_interval(hours => $2) - (due_at - requested_at),
           due_at = now() - make_interval(hours => $2),
           closes_at = now() - make_interval(hours => $2) + (closes_at - due_at)
       WHERE wait_id = $1`,
        [waitId, hoursPastDue]
      );
    }

    async function waitRow(waitId: string) {
      const { rows } = await ctx.pool.query(
        "SELECT state, cancel_reason FROM exomem_tenant_lock_waits WHERE wait_id = $1",
        [waitId]
      );
      return rows[0] as { state: string; cancel_reason: string | null };
    }

    /** The notice on its email and Home channels; the reply channel has its own cases below. */
    async function noticeCount(change: string) {
      const mail = await ctx.pool.query(
        "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE tenant_id = $1 AND kind = 'tenant_lock_notice' AND dedupe_key LIKE $2",
        [TENANT, `tenant_lock_notice:${change}:%`]
      );
      const home = await ctx.pool.query(
        "SELECT count(*)::int AS n FROM exomem_tenant_lock_home_notices WHERE tenant_id = $1 AND change = $2",
        [TENANT, change]
      );
      return { mail: mail.rows[0]!.n as number, home: home.rows[0]!.n as number };
    }

    function chosenProof<O extends "exportLockedCell" | "deleteLockedCell" | "cancelLockWait">(
      op: O,
      args: CeremonyArguments[O]
    ): CeremonyProof {
      return ctx.proofFor({ op, args, challenge: randomBytes(32).toString("base64url") });
    }

    async function exportCount() {
      const { rows } = await ctx.pool.query(
        "SELECT count(*)::int AS n FROM exomem_cloud_exports WHERE cell_id = $1",
        [CELL]
      );
      return rows[0]!.n as number;
    }

    async function encryptedExportBody(extra: Record<string, unknown> = {}) {
      return {
        format: "age-v1",
        export_id: randomUUID(),
        recipient: await identityToRecipient(await generateIdentity()),
        ...extra,
      };
    }

    async function errorCode(response: Response) {
      return ((await response.json()) as { error: { code: string } }).error.code;
    }

    /** An access token for the CLI client, as `exomem cloud export` presents it. */
    async function mintCliToken() {
      const client = await ctx.pool.query(
        "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
      );
      const clientId = client.rows[0]!.id as string;
      const scopes = ["exomem.read", "exomem.write"];
      const grant = await ctx.pool.query(
        "INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        [LOCK_TEST_IDS.user, TENANT, clientId, RESOURCE, scopes]
      );
      const family = await ctx.pool.query(
        "INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at) VALUES ($1, $2, now() + interval '1 day') RETURNING id",
        [grant.rows[0]!.id, clientId]
      );
      const token = generateExternalToken();
      await ctx.pool.query(
        "INSERT INTO exomem_oauth_access_tokens (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at) VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 hour')",
        [digestSecret(token), grant.rows[0]!.id, family.rows[0]!.id, clientId, RESOURCE, scopes]
      );
      return token;
    }

    async function deletionToken() {
      const token = generateExternalToken();
      await createDeletionConfirmationToken({
        userId: LOCK_TEST_IDS.user,
        tenantId: TENANT,
        tokenDigest: digestSecret(token),
        expiresAt: new Date(Date.now() + 10 * 60_000),
      });
      return token;
    }

    async function tokenConsumed(token: string) {
      const { rows } = await ctx.pool.query(
        "SELECT consumed_at IS NOT NULL AS consumed FROM exomem_access_tokens WHERE token_digest = $1",
        [digestSecret(token)]
      );
      return rows[0]!.consumed as boolean;
    }

    const ownerSession = {
      id: SESSION,
      userId: LOCK_TEST_IDS.user,
      tenantId: TENANT,
      reviewerCredentialId: null,
    };
    // The finish steps reach the cell controller and billing; the gate is all these cases test.
    const deletionDeps = {
      reconcileCloud: async () => undefined,
      finishCloud: async () => undefined,
    };

    describe("starting a wait", () => {
      it("needs a fresh emailed code and, on an account with a passkey, a recent passkey check", async () => {
        await lockTheCell();
        await holdPasskey();
        await ctx.insertEmailCheck();
        await assert.rejects(startTenantLockWait(ctx.actor, { operation: "export" }), {
          code: "FACTOR_CHECK_REQUIRED",
        });
        await passFactorCheck();
        await ctx.pool.query("DELETE FROM exomem_session_email_checks WHERE session_id = $1", [
          SESSION,
        ]);
        await assert.rejects(startTenantLockWait(ctx.actor, { operation: "export" }), {
          code: "EMAIL_CHECK_REQUIRED",
        });

        const wait = await startWait("export");
        assert.equal(wait.state, "waiting");
        assert.equal(Date.parse(wait.dueAt) - Date.parse(wait.requestedAt), 168 * 3_600_000);
        // The matured request can be used for as long again as it waited.
        assert.equal(Date.parse(wait.closesAt) - Date.parse(wait.dueAt), 168 * 3_600_000);
        assert.deepEqual(await noticeCount("wait_started"), { mail: 1, home: 1 });
        assert.deepEqual((await lockStatus(ctx.actor)).wait, wait);
        assert.deepEqual(await readTenantLockHomeWait(TENANT), wait);
        // One live request per tenant.
        await assert.rejects(startWait("delete"), { code: "TENANT_LOCK_WAIT_LIVE" });
      });

      it("needs only the emailed code on an account with neither a passkey nor an app", async () => {
        await lockTheCell();
        await assert.rejects(startTenantLockWait(ctx.actor, { operation: "delete" }), {
          code: "EMAIL_CHECK_REQUIRED",
        });
        const wait = await startWait("delete");
        assert.equal(wait.operation, "delete");
      });

      it("refuses a re-key wait, in the function and on the route, and writes no row", async () => {
        await lockTheCell();
        await ctx.insertEmailCheck();
        await assert.rejects(startTenantLockWait(ctx.actor, { operation: "rekey" }), {
          code: "INVALID_REQUEST",
        });
        const refused = await waitPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/lock/wait", { operation: "rekey" })
        );
        assert.equal(refused.status, 400);
        const { rows } = await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_waits"
        );
        assert.equal(rows[0].n, 0);
      });

      it("starts and cancels through the owner's session routes", async () => {
        await lockTheCell();
        await ctx.insertEmailCheck();
        const started = await waitPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/lock/wait", { operation: "delete" })
        );
        assert.equal(started.status, 200);
        const { wait } = (await started.json()) as { wait: { waitId: string; operation: string } };
        assert.equal(wait.operation, "delete");
        const cancelled = await waitCancelPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/lock/wait/cancel", {
            proof: chosenProof("cancelLockWait", {}),
          })
        );
        assert.equal(cancelled.status, 200);
        assert.equal(((await cancelled.json()) as { cancelled: boolean }).cancelled, true);
        assert.deepEqual(await waitRow(wait.waitId), {
          state: "cancelled",
          cancel_reason: "ceremony",
        });
      });

      it("refuses a configured wait under three days, and the database refuses one too", async () => {
        await lockTheCell();
        process.env.EXOMEM_TENANT_LOCK_WAIT_HOURS = "48";
        await assert.rejects(startWait("export"));
        await assert.rejects(
          ctx.pool.query(
            `INSERT INTO exomem_tenant_lock_waits (cell_id, tenant_id, operation, requested_at, due_at, closes_at)
           VALUES ($1, $2, 'export', now(), now() + interval '48 hours', now() + interval '96 hours')`,
            [CELL, TENANT]
          ),
          /exomem_tenant_lock_waits_floor/
        );
      });
    });

    describe("the wait's clock", () => {
      it("matures a due wait with one due notice, then expires it after as long again", async () => {
        await lockTheCell();
        process.env.EXOMEM_TENANT_LOCK_WAIT_HOURS = "72";
        const wait = await startWait("export");
        assert.equal(Date.parse(wait.closesAt) - Date.parse(wait.dueAt), 72 * 3_600_000);
        assert.deepEqual(await sweepTenantLockWaits(), { matured: 0, expired: 0 });
        await shiftWait(wait.waitId, 1);
        // Home reads a due wait as matured before the sweep marks it: the export already takes it.
        assert.equal((await lockStatus(ctx.actor)).wait?.state, "matured");
        assert.equal((await readTenantLockHomeWait(TENANT))?.state, "matured");
        assert.deepEqual(await sweepTenantLockWaits(), { matured: 1, expired: 0 });
        assert.deepEqual(await sweepTenantLockWaits(), { matured: 0, expired: 0 });
        assert.equal((await waitRow(wait.waitId)).state, "matured");
        assert.deepEqual(await noticeCount("wait_due"), { mail: 1, home: 1 });

        await shiftWait(wait.waitId, 71);
        assert.deepEqual(await sweepTenantLockWaits(), { matured: 0, expired: 0 });
        await shiftWait(wait.waitId, 73);
        assert.deepEqual(await sweepTenantLockWaits(), { matured: 0, expired: 1 });
        assert.equal((await waitRow(wait.waitId)).state, "expired");
        assert.equal((await lockStatus(ctx.actor)).wait, null);
        assert.equal(await readTenantLockHomeWait(TENANT), null);
      });

      it("sends only the used notice when a wait is used before the sweep marks it", async () => {
        await lockTheCell();
        const wait = await startWait("export");
        await shiftWait(wait.waitId, 1);
        await ctx.insertEmailCheck();
        const used = await exomemExportsPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/exports", await encryptedExportBody())
        );
        assert.equal(used.status, 201);
        // The due notice says the request can still be cancelled, which is no longer true.
        assert.deepEqual(await noticeCount("wait_due"), { mail: 0, home: 0 });
        assert.deepEqual(await noticeCount("wait_used"), { mail: 1, home: 1 });
        assert.deepEqual(await sweepTenantLockWaits(), { matured: 0, expired: 0 });
        assert.deepEqual(await noticeCount("wait_due"), { mail: 0, home: 0 });
      });

      it("authorises nothing before its due time or after its finish window, swept or not", async () => {
        await lockTheCell();
        const wait = await startWait("export");
        await shiftWait(wait.waitId, -1);
        await ctx.insertEmailCheck();
        const early = await exomemExportsPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/exports", await encryptedExportBody())
        );
        assert.equal(early.status, 403);
        assert.equal(await errorCode(early), "TENANT_LOCK_UNLOCK_REQUIRED");
        await shiftWait(wait.waitId, 7 * 24 + 1);
        const late = await exomemExportsPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/exports", await encryptedExportBody())
        );
        assert.equal(await errorCode(late), "TENANT_LOCK_UNLOCK_REQUIRED");
        assert.equal(await exportCount(), 0);
      });
    });

    describe("cancelling a wait", () => {
      for (const state of ["waiting", "matured"] as const) {
        it(`cancels a ${state} wait under the cancel ceremony and refuses its proof twice`, async () => {
          await lockTheCell();
          const wait = await startWait("export");
          if (state === "matured") {
            await shiftWait(wait.waitId, 1);
            await sweepTenantLockWaits();
          }
          assert.equal((await waitRow(wait.waitId)).state, state);
          await assert.rejects(
            cancelTenantLockWait(ctx.actor, { proof: chosenProof("deleteLockedCell", {}) }),
            { code: "CEREMONY_PROOF_REFUSED" }
          );
          const proof = chosenProof("cancelLockWait", {});
          assert.deepEqual(await cancelTenantLockWait(ctx.actor, { proof }), { cancelled: true });
          assert.deepEqual(await waitRow(wait.waitId), {
            state: "cancelled",
            cancel_reason: "ceremony",
          });
          assert.deepEqual(await noticeCount("wait_cancelled"), { mail: 1, home: 1 });
          await assert.rejects(cancelTenantLockWait(ctx.actor, { proof }), {
            code: "CEREMONY_PROOF_REFUSED",
          });
        });
      }

      it("cancels a live wait when a passkey is removed under the lock's ceremony", async () => {
        await lockTheCell();
        const passkey = await holdPasskey();
        await passFactorCheck();
        const wait = await startWait("export");
        const credentialId = passkey.credentialId.toString("base64url");
        await revokePasskey(
          ownerSession,
          credentialId,
          ctx.proofFor({
            op: "revokePasskey",
            args: { credentialId },
            challenge: randomBytes(32).toString("base64url"),
          })
        );
        assert.deepEqual(await waitRow(wait.waitId), {
          state: "cancelled",
          cancel_reason: "ceremony",
        });
        assert.deepEqual(await noticeCount("wait_cancelled"), { mail: 1, home: 1 });
      });

      it("names the request's operation in its emails and Home rows", async () => {
        await lockTheCell();
        await startWait("export");
        await cancelTenantLockWait(ctx.actor, { proof: chosenProof("cancelLockWait", {}) });
        const sent: string[] = [];
        await drainExomemEmailOutbox(
          {},
          {
            sendEmail: async (input) => {
              sent.push(input.textContent);
              return { success: true };
            },
          }
        );
        const mail = sent.join("\n");
        assert.match(
          mail,
          /Someone asked to export your locked Evermatter without an unlock secret\./
        );
        assert.match(mail, /A waiting request to export your Evermatter was cancelled\./);
        assert.doesNotMatch(mail, /export, delete or re-key/);
        const home = await listTenantLockHomeNotices(TENANT);
        assert.deepEqual(home.map((notice) => [notice.change, notice.operation]).sort(), [
          ["wait_cancelled", "export"],
          ["wait_started", "export"],
        ]);
      });

      it("keeps another tenant's wait out of reach", async () => {
        await lockTheCell();
        const wait = await startWait("export");
        await shiftWait(wait.waitId, 1);
        const other = {
          kind: "owner" as const,
          userId: randomUUID(),
          tenantId: randomUUID(),
          sessionId: randomUUID(),
          reviewer: false,
        };
        await ctx.pool.query(
          "INSERT INTO exomem_users (id, email) VALUES ($1, 'other-owner@example.com')",
          [other.userId]
        );
        await ctx.pool.query(
          "INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')",
          [other.tenantId, other.userId]
        );
        await ctx.pool.query(
          `INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at, auth_methods)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', ARRAY['email_code'])`,
          [other.sessionId, other.userId, other.tenantId, randomBytes(32), randomBytes(32)]
        );
        await ctx.pool.query(
          "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
          [LOCK_TEST_IDS.otherCell, other.tenantId]
        );
        await ctx.pool.query(
          `INSERT INTO exomem_tenant_lock_keys (cell_id, tenant_id, ceremony_public_key, ceremony_key_registered_at, key_check_value, root_key_version, warning_acknowledged_at)
         VALUES ($1, $2, $3, now(), $4, 1, now())`,
          [
            LOCK_TEST_IDS.otherCell,
            other.tenantId,
            Buffer.from(ctx.ceremonyPublicKey, "hex"),
            randomBytes(16),
          ]
        );
        await ctx.enableDirectly(LOCK_TEST_IDS.otherCell);
        await ctx.pool.query(
          "INSERT INTO exomem_session_email_checks (session_id, code_digest, expires_at, passed_at) VALUES ($1, $2, now() + interval '10 minutes', now())",
          [other.sessionId, randomBytes(32)]
        );

        await assert.rejects(
          withExomemTransaction((tx) =>
            authorizeLockedCellOperation(tx, other, {
              cellId: LOCK_TEST_IDS.otherCell,
              ceremony: "exportLockedCell",
              args: { exportId: randomUUID(), recipient: null, supersedesExportId: null },
              wait: "export",
              proof: null,
              totpCode: null,
            })
          ),
          { code: "TENANT_LOCK_UNLOCK_REQUIRED" }
        );
        const challenge = randomBytes(32).toString("base64url");
        const iat = Math.floor(Date.now() / 1000) - 1;
        const message = ceremonyProofMessage({
          op: "cancelLockWait",
          argumentHash: ceremonyArgumentHash("cancelLockWait", {}),
          cell: LOCK_TEST_IDS.otherCell,
          sessionId: other.sessionId,
          challenge,
          iat,
          exp: iat + 240,
        });
        const proof = {
          challenge,
          iat,
          exp: iat + 240,
          signature: sign(null, message, ctx.ceremonyKeys.privateKey).toString("base64url"),
        };
        assert.deepEqual(await cancelTenantLockWait(other, { proof }), { cancelled: false });
        assert.equal((await lockStatus(other)).wait, null);
        assert.equal((await waitRow(wait.waitId)).state, "waiting");
      });
    });

    // Home's removal of a passkey and of the app (design D3's former "Known gap"): under the lock
    // the route needs the cell's proof, even with a fresh factor check on the session.
    describe("Home's removal of a passkey", () => {
      async function passkeyRow(passkey: SoftwarePasskey) {
        const { rows } = await ctx.pool.query(
          "SELECT id, revoked_at FROM exomem_passkeys WHERE credential_id = $1",
          [passkey.credentialId]
        );
        return rows[0] as { id: string; revoked_at: Date | null };
      }

      async function removeFromHome(passkey: SoftwarePasskey, body?: unknown) {
        const { id } = await passkeyRow(passkey);
        const path = `/api/exomem/access/factors/passkeys/${id}`;
        return passkeyDelete(ctx.browserRequest("DELETE", path, body), {
          params: Promise.resolve({ id }),
        });
      }

      function revokeProof(passkey: SoftwarePasskey) {
        return ctx.proofFor({
          op: "revokePasskey",
          args: { credentialId: passkey.credentialId.toString("base64url") },
          challenge: randomBytes(32).toString("base64url"),
        });
      }

      it("refuses a removal without a proof under the lock and removes nothing", async () => {
        await lockTheCell();
        const passkey = await holdPasskey();
        await holdPasskey();
        await passFactorCheck();
        const response = await removeFromHome(passkey);
        assert.equal(response.status, 403);
        assert.equal(await errorCode(response), "CEREMONY_PROOF_REFUSED");
        assert.equal((await passkeyRow(passkey)).revoked_at, null);
      });

      it("removes it under its ceremony and keeps the removal notice", async () => {
        await lockTheCell();
        const passkey = await holdPasskey();
        await holdPasskey();
        const response = await removeFromHome(passkey, { proof: revokeProof(passkey) });
        assert.equal(response.status, 200);
        assert.notEqual((await passkeyRow(passkey)).revoked_at, null);
        const { rows } = await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE tenant_id = $1 AND dedupe_key LIKE 'sign_in_factor_notice:passkey_removed:%'",
          [TENANT]
        );
        assert.equal(rows[0]!.n, 1);
      });

      it("refuses a proof for another operation or another credential", async () => {
        await lockTheCell();
        const passkey = await holdPasskey();
        const other = await holdPasskey();
        await passFactorCheck();
        const appProof = ctx.proofFor({
          op: "removeApp",
          args: { appId: randomUUID() },
          challenge: randomBytes(32).toString("base64url"),
        });
        for (const proof of [appProof, revokeProof(other)]) {
          const response = await removeFromHome(passkey, { proof });
          assert.equal(await errorCode(response), "CEREMONY_PROOF_REFUSED");
        }
        assert.equal((await passkeyRow(passkey)).revoked_at, null);
        assert.equal((await passkeyRow(other)).revoked_at, null);
      });

      it("asks an enrolled app's code after the proof, and removes nothing without it", async () => {
        await lockTheCell();
        const secret = await ctx.insertTotp();
        const passkey = await holdPasskey();
        const refused = await removeFromHome(passkey, { proof: revokeProof(passkey) });
        assert.equal(await errorCode(refused), "FACTOR_REFUSED");
        assert.equal((await passkeyRow(passkey)).revoked_at, null);
        const removed = await removeFromHome(passkey, {
          proof: revokeProof(passkey),
          totpCode: totpTestCode(secret),
        });
        assert.equal(removed.status, 200);
        assert.notEqual((await passkeyRow(passkey)).revoked_at, null);
      });

      it("keeps the passkey whose wrap is the cell's last working unlock method", async () => {
        await lockTheCell();
        const passkey = await holdPasskey();
        await ctx.pool.query(
          `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, credential_id, wrap_format_version, root_key_version, ciphertext, prf_salt)
           VALUES ($1, $2, 'prf_passkey', $3, 1, 1, $4, $5)`,
          [CELL, TENANT, passkey.credentialId, lockCiphertext(), randomBytes(32)]
        );
        const refused = await removeFromHome(passkey, { proof: revokeProof(passkey) });
        assert.equal(refused.status, 409);
        assert.equal(await errorCode(refused), "TENANT_LOCK_LAST_UNLOCK_METHOD");
        assert.equal((await passkeyRow(passkey)).revoked_at, null);
        // A password wrap is another working method, so the passkey may go.
        await ctx.pool.query(
          `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, wrap_format_version, root_key_version, ciphertext, password_salt, argon2_memory_kib, argon2_iterations, argon2_parallelism, check_public_key)
           VALUES ($1, $2, 'password', 1, 1, $3, $4, 65536, 3, 4, $5)`,
          [CELL, TENANT, lockCiphertext(), randomBytes(16), randomBytes(32)]
        );
        const removed = await removeFromHome(passkey, { proof: revokeProof(passkey) });
        assert.equal(removed.status, 200);
      });

      it("on an unlocked cell, needs the factor check whatever proof a registered ceremony key signs", async () => {
        await registerCeremonyKeyUnlocked();
        const passkey = await holdPasskey();
        await holdPasskey();
        const response = await removeFromHome(passkey, { proof: revokeProof(passkey) });
        assert.equal(await errorCode(response), "FACTOR_CHECK_REQUIRED");
        assert.equal((await passkeyRow(passkey)).revoked_at, null);
        // The keys side takes a proof on an unlocked cell, so that key must prove nothing there.
        await passFactorCheck();
        await assert.rejects(
          revokePasskey(
            ownerSession,
            passkey.credentialId.toString("base64url"),
            revokeProof(passkey)
          ),
          { code: "CEREMONY_PROOF_REFUSED" }
        );
        assert.equal((await passkeyRow(passkey)).revoked_at, null);
      });

      for (const lockOff of ["an unlocked cell", "the switch off"] as const) {
        it(`with ${lockOff}, needs the factor check as before and no proof`, async () => {
          if (lockOff === "the switch off") {
            await lockTheCell();
            process.env.EXOMEM_TENANT_LOCK = "false";
          }
          const passkey = await holdPasskey();
          await holdPasskey();
          const unchecked = await removeFromHome(passkey);
          assert.equal(await errorCode(unchecked), "FACTOR_CHECK_REQUIRED");
          await passFactorCheck();
          const removed = await removeFromHome(passkey);
          assert.equal(removed.status, 200);
          assert.notEqual((await passkeyRow(passkey)).revoked_at, null);
        });
      }
    });

    describe("Home's removal of the authenticator app", () => {
      async function appRow() {
        const { rows } = await ctx.pool.query(
          "SELECT removed_at, consecutive_misses FROM exomem_totp_authenticators WHERE tenant_id = $1",
          [TENANT]
        );
        return rows[0] as { removed_at: Date | null; consecutive_misses: number };
      }

      function removeApp(body?: unknown) {
        return appDelete(ctx.browserRequest("DELETE", "/api/exomem/access/factors/app", body));
      }

      async function removeAppProof() {
        const { rows } = await ctx.pool.query(
          "SELECT id FROM exomem_totp_authenticators WHERE tenant_id = $1 AND removed_at IS NULL",
          [TENANT]
        );
        return ctx.proofFor({
          op: "removeApp",
          args: { appId: rows[0]!.id as string },
          challenge: randomBytes(32).toString("base64url"),
        });
      }

      it("refuses a removal without a proof under the lock and keeps the app", async () => {
        await lockTheCell();
        await ctx.insertTotp();
        await passFactorCheck();
        const response = await removeApp();
        assert.equal(response.status, 403);
        assert.equal(await errorCode(response), "CEREMONY_PROOF_REFUSED");
        assert.equal((await appRow()).removed_at, null);
      });

      it("removes it under its ceremony and its code, and keeps the removal notice", async () => {
        await lockTheCell();
        const secret = await ctx.insertTotp();
        const response = await removeApp({
          proof: await removeAppProof(),
          totpCode: totpTestCode(secret),
        });
        assert.equal(response.status, 200);
        assert.notEqual((await appRow()).removed_at, null);
        const { rows } = await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE tenant_id = $1 AND dedupe_key LIKE 'sign_in_factor_notice:app_removed:%'",
          [TENANT]
        );
        assert.equal(rows[0]!.n, 1);
      });

      it("refuses a proof for another operation without spending an app miss", async () => {
        await lockTheCell();
        await ctx.insertTotp();
        await passFactorCheck();
        for (const proof of [
          chosenProof("cancelLockWait", {}),
          ctx.proofFor({
            op: "revokePasskey",
            args: { credentialId: randomBytes(16).toString("base64url") },
            challenge: randomBytes(32).toString("base64url"),
          }),
        ]) {
          const response = await removeApp({ proof });
          assert.equal(await errorCode(response), "CEREMONY_PROOF_REFUSED");
        }
        assert.deepEqual(await appRow(), { removed_at: null, consecutive_misses: 0 });
      });

      it("asks the app's code after the proof, and keeps the app without it", async () => {
        await lockTheCell();
        const secret = await ctx.insertTotp();
        const refused = await removeApp({ proof: await removeAppProof() });
        assert.equal(await errorCode(refused), "FACTOR_REFUSED");
        assert.equal((await appRow()).removed_at, null);
        const removed = await removeApp({
          proof: await removeAppProof(),
          totpCode: totpTestCode(secret),
        });
        assert.equal(removed.status, 200);
        assert.notEqual((await appRow()).removed_at, null);
      });

      it("refuses a proof for another app", async () => {
        await lockTheCell();
        await ctx.insertTotp();
        const response = await removeApp({
          proof: ctx.proofFor({
            op: "removeApp",
            args: { appId: randomUUID() },
            challenge: randomBytes(32).toString("base64url"),
          }),
        });
        assert.equal(await errorCode(response), "CEREMONY_PROOF_REFUSED");
        assert.deepEqual(await appRow(), { removed_at: null, consecutive_misses: 0 });
      });

      it("on an unlocked cell, needs the factor check whatever proof a registered ceremony key signs", async () => {
        await registerCeremonyKeyUnlocked();
        await ctx.insertTotp();
        const response = await removeApp({ proof: await removeAppProof() });
        assert.equal(await errorCode(response), "FACTOR_CHECK_REQUIRED");
        assert.equal((await appRow()).removed_at, null);
      });

      it("cancels a live wait under its ceremony", async () => {
        await lockTheCell();
        const secret = await ctx.insertTotp();
        await passFactorCheck();
        const wait = await startWait("delete");
        const response = await removeApp({
          proof: await removeAppProof(),
          totpCode: totpTestCode(secret),
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await waitRow(wait.waitId), {
          state: "cancelled",
          cancel_reason: "ceremony",
        });
        assert.deepEqual(await noticeCount("wait_cancelled"), { mail: 1, home: 1 });
      });

      it("lets a locked app's two codes unlock, cancel a live wait and then remove the app", async () => {
        await lockTheCell();
        const secret = await ctx.insertTotp(true);
        const recovery = await ctx.addCodeKey("recovery", 1);
        await ctx.pool.query(
          `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, code_key_id, wrap_format_version, root_key_version, ciphertext)
           VALUES ($1, $2, 'recovery_code', $3, 1, 1, $4)`,
          [CELL, TENANT, recovery.id, lockCiphertext()]
        );
        await passFactorCheck();
        const wait = await startWait("delete");
        const served = await unlockCodeWrap(ctx.actor, {
          cellId: CELL,
          kind: "recovery",
          totpCode: totpTestCode(secret),
          nextTotpCode: totpTestCode(secret, new Date(Date.now() + 30_000)),
        });
        assert.equal(typeof served.wrap, "string");
        // As Home's unlock does with the unwrapped key: cancel the wait, then remove the app.
        const cancelled = await cancelTenantLockWait(ctx.actor, {
          proof: chosenProof("cancelLockWait", {}),
        });
        assert.deepEqual(cancelled, { cancelled: true });
        assert.deepEqual(await waitRow(wait.waitId), {
          state: "cancelled",
          cancel_reason: "ceremony",
        });
        // The unlock spent the pair's two time steps; the app's next period would allow a new
        // code, and this rewinds to it instead of waiting.
        await ctx.pool.query("UPDATE exomem_totp_authenticators SET last_accepted_step = NULL");
        const response = await removeApp({
          proof: await removeAppProof(),
          totpCode: totpTestCode(secret),
        });
        assert.equal(response.status, 200);
        assert.notEqual((await appRow()).removed_at, null);
      });

      for (const lockOff of ["an unlocked cell", "the switch off"] as const) {
        it(`with ${lockOff}, needs the factor check as before and no proof`, async () => {
          if (lockOff === "the switch off") {
            await lockTheCell();
            process.env.EXOMEM_TENANT_LOCK = "false";
          }
          await ctx.insertTotp();
          const unchecked = await removeApp();
          assert.equal(await errorCode(unchecked), "FACTOR_CHECK_REQUIRED");
          await passFactorCheck();
          const removed = await removeApp();
          assert.equal(removed.status, 200);
          assert.notEqual((await appRow()).removed_at, null);
        });
      }
    });

    describe("Home's confirm of a new authenticator app", () => {
      async function enrolApp(recovery = false) {
        const enrolled = await appEnrolPost(
          ctx.browserRequest("POST", "/api/exomem/access/factors/app", undefined, recovery)
        );
        assert.equal(enrolled.status, 200);
        return (await enrolled.json()) as { authenticatorId: string; secretText: string };
      }

      function confirmApp(
        enrolment: { authenticatorId: string; secretText: string },
        proof?: CeremonyProof,
        recovery = false
      ) {
        const code = new TOTP({
          secret: Secret.fromBase32(enrolment.secretText),
          digits: 6,
          period: 30,
          algorithm: "SHA1",
        }).generate();
        return appConfirmPost(
          ctx.browserRequest(
            "POST",
            "/api/exomem/access/factors/app/confirm",
            {
              code,
              authenticatorId: enrolment.authenticatorId,
              ...(proof ? { proof } : {}),
            },
            recovery
          )
        );
      }

      async function appConfirmed() {
        const { rows } = await ctx.pool.query(
          "SELECT confirmed_at FROM exomem_totp_authenticators WHERE tenant_id = $1 AND removed_at IS NULL",
          [TENANT]
        );
        return rows[0]?.confirmed_at != null;
      }

      it("under the lock, refuses a confirm without the cell's proof for that enrolment", async () => {
        await lockTheCell();
        await holdPasskey();
        await passFactorCheck();
        const enrolment = await enrolApp();
        const unproved = await confirmApp(enrolment);
        assert.equal(await errorCode(unproved), "CEREMONY_PROOF_REFUSED");
        assert.equal(await appConfirmed(), false);
        const misbound = await confirmApp(
          enrolment,
          ctx.proofFor({
            op: "addApp",
            args: { authenticatorId: randomUUID() },
            challenge: randomBytes(32).toString("base64url"),
          })
        );
        assert.equal(await errorCode(misbound), "CEREMONY_PROOF_REFUSED");
        assert.equal(await appConfirmed(), false);
        const proved = await confirmApp(
          enrolment,
          ctx.proofFor({
            op: "addApp",
            args: { authenticatorId: enrolment.authenticatorId },
            challenge: randomBytes(32).toString("base64url"),
          })
        );
        assert.equal(proved.status, 200);
        assert.equal(await appConfirmed(), true);
      });

      it("with the lock off, confirms on the factor check as before", async () => {
        await holdPasskey();
        await passFactorCheck();
        const confirmed = await confirmApp(await enrolApp());
        assert.equal(confirmed.status, 200);
        assert.equal(await appConfirmed(), true);
      });

      // A recovery session holds no root to sign with: the code-key signature and the mailbox
      // proof that recovery checks stand in for the cell's proof on the first factor.
      it("under the lock, confirms a recovery session's first app on the recovery checks and no proof", async () => {
        await lockTheCell();
        await ctx.addCodeKey("recovery");
        await ctx.pool.query(
          "UPDATE exomem_tenants SET factors_pending_since = now() WHERE id = $1",
          [TENANT]
        );
        const recoverySession = await ctx.pool.query<{ id: string }>(
          `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, auth_methods, expires_at)
           VALUES ($1, $2, $3, ARRAY['email_code'], now() + interval '1 hour') RETURNING id`,
          [TENANT, digestSecret(ctx.recoveryCookie), digestSecret(ctx.recoveryCsrf)]
        );
        const enrolment = await enrolApp(true);
        const unsigned = await confirmApp(enrolment, undefined, true);
        assert.equal(await errorCode(unsigned), "FACTOR_CHECK_REQUIRED");
        assert.equal(await appConfirmed(), false);

        // The recovery's code-key signature, as the recovery route records it.
        await ctx.pool.query(
          "UPDATE exomem_recovery_sessions SET auth_methods = ARRAY['email_code', 'code_key'] WHERE id = $1",
          [recoverySession.rows[0]!.id]
        );
        const recovered = await confirmApp(enrolment, undefined, true);
        assert.equal(recovered.status, 200);
        assert.equal(((await recovered.json()) as { status?: string }).status, "recovered");
        assert.equal(await appConfirmed(), true);
        const { rows } = await ctx.pool.query(
          "SELECT factors_pending_since FROM exomem_tenants WHERE id = $1",
          [TENANT]
        );
        assert.equal(rows[0]!.factors_pending_since, null);
      });
    });

    describe("the export gate", () => {
      it("refuses a bearer on every export path and tells it to use Home", async () => {
        await lockTheCell();
        const token = await mintCliToken();
        for (const [path, post] of [
          ["/api/exomem/cloud/exports", exomemExportsPost],
          ["/api/evermatter/cloud/exports", evermatterExportsPost],
        ] as const) {
          const response = await post(
            new Request(`https://app.example.test${path}`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify(
                await encryptedExportBody({ proof: chosenProof("cancelLockWait", {}) })
              ),
            })
          );
          assert.equal(response.status, 403, path);
          assert.equal(await errorCode(response), "TENANT_LOCK_HOME_REQUIRED", path);
        }
        assert.equal(await exportCount(), 0);
      });

      it("refuses a session with no secret, a proof for another operation and a legacy archive", async () => {
        await lockTheCell();
        const post = (body: unknown) =>
          exomemExportsPost(ctx.browserRequest("POST", "/api/exomem/cloud/exports", body));
        const bare = await post(await encryptedExportBody());
        assert.equal(await errorCode(bare), "TENANT_LOCK_UNLOCK_REQUIRED");
        const body = await encryptedExportBody();
        const wrongOp = await post({ ...body, proof: chosenProof("deleteLockedCell", {}) });
        assert.equal(await errorCode(wrongOp), "CEREMONY_PROOF_REFUSED");
        const otherExport = chosenProof("exportLockedCell", {
          exportId: randomUUID(),
          recipient: body.recipient,
          supersedesExportId: null,
        });
        const wrongArgs = await post({ ...body, proof: otherExport });
        assert.equal(await errorCode(wrongArgs), "CEREMONY_PROOF_REFUSED");
        await ctx.pool.query(
          "UPDATE exomem_cloud_cells SET encrypted_exports_enrolled_at = NULL WHERE cell_id = $1",
          [CELL]
        );
        const legacy = await post({});
        assert.equal(await errorCode(legacy), "EXPORT_ENCRYPTION_REQUIRED");
        assert.equal(await exportCount(), 0);
      });

      for (const locked of [false, true]) {
        it(`refuses a bad proof before it reads the codes of ${locked ? "a locked" : "an"} authenticator app`, async () => {
          await lockTheCell();
          const secret = await ctx.insertTotp(locked);
          // A cookie-only caller with a well-formed proof for another operation and the right codes.
          const response = await exomemExportsPost(
            ctx.browserRequest("POST", "/api/exomem/cloud/exports", {
              ...(await encryptedExportBody()),
              proof: chosenProof("deleteLockedCell", {}),
              totpCode: totpTestCode(secret),
              nextTotpCode: totpTestCode(secret, new Date(Date.now() + 30_000)),
            })
          );
          assert.equal(await errorCode(response), "CEREMONY_PROOF_REFUSED");
          const { rows } = await ctx.pool.query(
            "SELECT consecutive_misses, last_accepted_step, locked_at IS NOT NULL AS locked FROM exomem_totp_authenticators WHERE tenant_id = $1",
            [TENANT]
          );
          assert.deepEqual(rows[0], { consecutive_misses: 0, last_accepted_step: null, locked });
        });
      }

      it("takes a locked app's two consecutive codes, lifts its lock, and refuses one code", async () => {
        await lockTheCell();
        const secret = await ctx.insertTotp(true);
        const body = await encryptedExportBody();
        const post = (codes: Record<string, string>) =>
          exomemExportsPost(
            ctx.browserRequest("POST", "/api/exomem/cloud/exports", {
              ...body,
              proof: chosenProof("exportLockedCell", {
                exportId: body.export_id,
                recipient: body.recipient,
                supersedesExportId: null,
              }),
              ...codes,
            })
          );
        const now = totpTestCode(secret);
        const one = await post({ totpCode: now });
        assert.equal(one.status, 423);
        assert.equal(await errorCode(one), "AUTHENTICATOR_PAIR_REQUIRED");
        assert.equal(await exportCount(), 0);

        const next = totpTestCode(secret, new Date(Date.now() + 30_000));
        const pair = await post({ totpCode: now, nextTotpCode: next });
        assert.equal(pair.status, 201);
        assert.equal(await exportCount(), 1);
        const { rows } = await ctx.pool.query(
          "SELECT consecutive_misses, locked_at FROM exomem_totp_authenticators WHERE tenant_id = $1",
          [TENANT]
        );
        assert.deepEqual(rows[0], { consecutive_misses: 0, locked_at: null });
      });

      it("exports under its ceremony with one notice, cancels a live wait and fits the body cap", async () => {
        await lockTheCell();
        const wait = await startWait("delete");
        const body = await encryptedExportBody();
        const proof = chosenProof("exportLockedCell", {
          exportId: body.export_id,
          recipient: body.recipient,
          supersedesExportId: null,
        });
        const request = { ...body, proof, totpCode: "12345678", nextTotpCode: "12345678" };
        assert.ok(Buffer.byteLength(JSON.stringify(request)) <= 1024);
        const response = await exomemExportsPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/exports", request)
        );
        assert.equal(response.status, 201);
        assert.equal(await exportCount(), 1);
        assert.deepEqual(await noticeCount("export_started"), { mail: 1, home: 1 });
        assert.equal((await waitRow(wait.waitId)).state, "cancelled");
        assert.deepEqual(await noticeCount("wait_cancelled"), { mail: 1, home: 1 });
      });

      it("uses a matured wait once, with the start factors again, and a later ceremony cannot undo it", async () => {
        await lockTheCell();
        await holdPasskey();
        await passFactorCheck();
        const wait = await startWait("export");
        await shiftWait(wait.waitId, 1);
        await sweepTenantLockWaits();
        await ctx.pool.query("UPDATE exomem_sessions SET factor_checked_at = NULL WHERE id = $1", [
          SESSION,
        ]);
        const post = (body: unknown) =>
          exomemExportsPost(ctx.browserRequest("POST", "/api/exomem/cloud/exports", body));

        // A thief holding only the cookie has neither a fresh passkey check nor the mailbox.
        const thief = await post(await encryptedExportBody());
        assert.equal(await errorCode(thief), "FACTOR_CHECK_REQUIRED");
        await passFactorCheck();
        const noCode = await post(await encryptedExportBody());
        assert.equal(await errorCode(noCode), "EMAIL_CHECK_REQUIRED");
        assert.equal((await waitRow(wait.waitId)).state, "matured");
        assert.equal(await exportCount(), 0);

        await ctx.insertEmailCheck();
        const first = await encryptedExportBody();
        const used = await post(first);
        assert.equal(used.status, 201);
        assert.equal((await waitRow(wait.waitId)).state, "used");
        assert.deepEqual(await noticeCount("wait_used"), { mail: 1, home: 1 });

        await ctx.insertEmailCheck();
        const again = await post(
          await encryptedExportBody({ supersedes_export_id: first.export_id })
        );
        assert.equal(await errorCode(again), "TENANT_LOCK_UNLOCK_REQUIRED");
        assert.deepEqual(
          await cancelTenantLockWait(ctx.actor, { proof: chosenProof("cancelLockWait", {}) }),
          { cancelled: false }
        );
        assert.equal((await waitRow(wait.waitId)).state, "used");
        assert.equal(await exportCount(), 1);
        assert.deepEqual(await noticeCount("wait_used"), { mail: 1, home: 1 });
      });

      it("refuses a wait made for another operation", async () => {
        await lockTheCell();
        const wait = await startWait("delete");
        await shiftWait(wait.waitId, 1);
        await ctx.insertEmailCheck();
        const response = await exomemExportsPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/exports", await encryptedExportBody())
        );
        assert.equal(await errorCode(response), "TENANT_LOCK_UNLOCK_REQUIRED");
        assert.equal((await waitRow(wait.waitId)).state, "waiting");
      });
    });

    describe("the deletion gate", () => {
      it("refuses without a secret or with a proof for another operation, and keeps the email token", async () => {
        await lockTheCell();
        const token = await deletionToken();
        await assert.rejects(confirmDeletion(token, ownerSession, deletionDeps), {
          code: "TENANT_LOCK_UNLOCK_REQUIRED",
        });
        await assert.rejects(
          confirmDeletion(token, ownerSession, deletionDeps, {
            proof: chosenProof("cancelLockWait", {}),
            totpCode: null,
          }),
          { code: "CEREMONY_PROOF_REFUSED" }
        );
        assert.equal(await tokenConsumed(token), false);
      });

      it("deletes under its ceremony, and a replay of the proof is refused", async () => {
        await lockTheCell();
        const proof = chosenProof("deleteLockedCell", {});
        // A wrong token rolls the gate back, so the proof is still unspent for the real token.
        await assert.rejects(
          confirmDeletion(generateExternalToken(), ownerSession, deletionDeps, {
            proof,
            totpCode: null,
          }),
          { code: "ACCESS_TOKEN_INVALID" }
        );
        const token = await deletionToken();
        assert.deepEqual(
          await confirmDeletion(token, ownerSession, deletionDeps, { proof, totpCode: null }),
          { state: "deletion_pending" }
        );
        assert.equal(await tokenConsumed(token), true);

        // Put the account back as it was, so only the spent proof can refuse the second try.
        await ctx.pool.query("UPDATE exomem_tenants SET status = 'active' WHERE id = $1", [TENANT]);
        await ctx.pool.query("UPDATE exomem_sessions SET revoked_at = NULL WHERE id = $1", [
          SESSION,
        ]);
        const second = await deletionToken();
        await assert.rejects(
          confirmDeletion(second, ownerSession, deletionDeps, { proof, totpCode: null }),
          { code: "CEREMONY_PROOF_REFUSED" }
        );
        assert.equal(await tokenConsumed(second), false);
      });

      it("uses a matured delete wait only with the start factors, and queues no lock notice", async () => {
        await lockTheCell();
        await holdPasskey();
        await passFactorCheck();
        const wait = await startWait("delete");
        await shiftWait(wait.waitId, 1);
        await ctx.pool.query("UPDATE exomem_sessions SET factor_checked_at = NULL WHERE id = $1", [
          SESSION,
        ]);
        await ctx.insertEmailCheck();
        const token = await deletionToken();
        await assert.rejects(confirmDeletion(token, ownerSession, deletionDeps), {
          code: "FACTOR_CHECK_REQUIRED",
        });
        assert.equal(await tokenConsumed(token), false);
        assert.equal((await waitRow(wait.waitId)).state, "waiting");

        await passFactorCheck();
        assert.deepEqual(await confirmDeletion(token, ownerSession, deletionDeps), {
          state: "deletion_pending",
        });
        assert.equal((await waitRow(wait.waitId)).state, "used");
        // The account's own deletion email tells the owner; a lock notice could never send.
        assert.deepEqual(await noticeCount("wait_used"), { mail: 0, home: 0 });
      });

      it("takes the proof through the confirmation route", async () => {
        await lockTheCell();
        const token = await deletionToken();
        const response = await deletionConfirmPost(
          new NextRequest("https://app.example.test/api/exomem/deletion/confirm", {
            method: "POST",
            headers: ctx.browserRequest("POST", "/").headers,
            body: JSON.stringify({ token, proof: chosenProof("deleteLockedCell", {}) }),
          })
        );
        assert.equal(response.status, 202);
        assert.equal(await tokenConsumed(token), true);
      });
    });

    describe("after the locked cell is gone", () => {
      // A billing lapse or a leave move deletes the locked cell; its lock record stays behind.
      async function deleteTheLockedCell() {
        await ctx.pool.query(
          "UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1",
          [CELL]
        );
      }

      it("deletes the account with the emailed token alone", async () => {
        await lockTheCell();
        await deleteTheLockedCell();
        const token = await deletionToken();
        assert.deepEqual(await confirmDeletion(token, ownerSession, deletionDeps), {
          state: "deletion_pending",
        });
        assert.equal(await tokenConsumed(token), true);
      });

      it("exports a new standard cell without a lock secret", async () => {
        await lockTheCell();
        await deleteTheLockedCell();
        await ctx.pool.query(
          "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready, observed_image, encrypted_exports_enrolled_at) VALUES ($1, $2, 'running', true, $3, now())",
          [LOCK_TEST_IDS.otherCell, TENANT, IMAGE]
        );
        const response = await exomemExportsPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/exports", await encryptedExportBody())
        );
        assert.equal(response.status, 201);
        await assert.rejects(startWait("export"), { code: "TENANT_LOCK_WAIT_NOT_NEEDED" });
      });

      it("leaves the sign-in reset, the code keys and the factors card unlocked", async () => {
        await lockTheCell();
        const lockOn = () => withExomemTransaction((tx) => keysSideRecords.lockOn(tx, TENANT));
        assert.equal(await lockOn(), true);
        await deleteTheLockedCell();
        // The sign-in reset's start, finish and cancel read exactly this.
        assert.equal(await lockOn(), false);

        const card = await factorsGet(ctx.browserRequest("GET", "/api/exomem/access/factors"));
        assert.equal(card.status, 200);
        assert.equal(((await card.json()) as { lockOn: boolean }).lockOn, false);

        await ctx.insertEmailCheck();
        const key = {
          kind: "contact" as const,
          version: 1,
          publicKey: randomBytes(32).toString("hex"),
        };
        const added = await changeCodeKeysFromHome(
          ctx.actor,
          { op: "add", key },
          { factorsOn: true, records: keysSideRecords }
        );
        assert.equal(added.codeKeyIds.length, 1);
      });

      it("ends the cell's live wait in the deleting write, so the assistants drop it and a new cell can ask", async () => {
        await lockTheCell();
        const token = await mintCliToken();
        const wait = await startWait("export");
        await deleteTheLockedCell();
        assert.deepEqual(await waitRow(wait.waitId), {
          state: "cancelled",
          cancel_reason: "cell_deleted",
        });

        await ctx.pool.query(
          "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
          [LOCK_TEST_IDS.otherCell, TENANT]
        );
        await ctx.insertCeremonyKey(LOCK_TEST_IDS.otherCell);
        await ctx.enableDirectly(LOCK_TEST_IDS.otherCell);
        const notice = await findCloudOAuthAccessToken(digestSecret(token), [RESOURCE]);
        assert.equal(notice?.lockNotice ?? null, null);
        const next = await startWait("delete");
        assert.equal(next.operation, "delete");
      });

      it("ends a matured wait when a billing lapse deletes the cell", async () => {
        await lockTheCell();
        const wait = await startWait("export");
        await shiftWait(wait.waitId, 1);
        await sweepTenantLockWaits();
        const cancelledAt = new Date("2026-01-01T00:00:00Z");
        await ctx.pool.query(
          "INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state, source_occurred_at) VALUES ($1, 'paddle', 'cancelled', 'active', $2)",
          [TENANT, cancelledAt]
        );
        await ctx.pool.query(
          "UPDATE exomem_cloud_cells SET desired_state = 'read_only' WHERE cell_id = $1",
          [CELL]
        );
        const target = await reconcileCloudCellDesiredState(TENANT, {
          cancelledRetentionDays: 30,
          now: new Date(cancelledAt.getTime() + 31 * 86_400_000),
        });
        assert.equal(target, "deleted");
        assert.deepEqual(await waitRow(wait.waitId), {
          state: "cancelled",
          cancel_reason: "cell_deleted",
        });
      });
    });

    describe("with the switch off", () => {
      it("exports and deletes a cell with lock records exactly as before", async () => {
        await lockTheCell();
        process.env.EXOMEM_TENANT_LOCK = "false";
        const token = await mintCliToken();
        const bearer = (body: unknown) =>
          exomemExportsPost(
            new Request("https://app.example.test/api/exomem/cloud/exports", {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify(body),
            })
          );
        const withProof = await bearer(
          await encryptedExportBody({ proof: chosenProof("cancelLockWait", {}) })
        );
        assert.equal(withProof.status, 400);
        const created = await bearer(await encryptedExportBody());
        assert.equal(created.status, 201);

        const confirm = (body: unknown) =>
          deletionConfirmPost(
            new NextRequest("https://app.example.test/api/exomem/deletion/confirm", {
              method: "POST",
              headers: ctx.browserRequest("POST", "/").headers,
              body: JSON.stringify(body),
            })
          );
        const deletion = await deletionToken();
        const proofKey = await confirm({
          token: deletion,
          proof: chosenProof("deleteLockedCell", {}),
        });
        assert.equal(proofKey.status, 400);
        assert.equal(await tokenConsumed(deletion), false);
        const confirmed = await confirm({ token: deletion });
        assert.equal(confirmed.status, 202);
        assert.equal(await tokenConsumed(deletion), true);
      });
    });

    describe("the reply notice in the gateway's token lookup", () => {
      it("carries a live wait, then the cancel for the notice window, and nothing after", async () => {
        await lockTheCell();
        const token = await mintCliToken();
        const lookup = async () =>
          (await findCloudOAuthAccessToken(digestSecret(token), [RESOURCE]))?.lockNotice ?? null;
        assert.equal(await lookup(), null);

        const wait = await startWait("export");
        const live = await lookup();
        assert.equal(live?.kind, "wait");
        assert.equal(live?.kind === "wait" && live.dueAt.toISOString(), wait.dueAt);
        await shiftWait(wait.waitId, 1);
        await sweepTenantLockWaits();
        assert.equal((await lookup())?.kind, "wait");

        await cancelTenantLockWait(ctx.actor, { proof: chosenProof("cancelLockWait", {}) });
        const change = await lookup();
        assert.equal(change?.kind === "change" && change.change, "wait_cancelled");
        assert.equal(change?.kind === "change" && change.operation, "export");
        assert.equal(
          change?.kind === "change" && change.endsAt.getTime() - change.occurredAt.getTime(),
          72 * 3_600_000
        );
        // Dismissing the Home notice does not hide it from the assistant: the window is time.
        await ctx.pool.query("UPDATE exomem_tenant_lock_home_notices SET seen_at = now()");
        assert.equal((await lookup())?.kind, "change");

        process.env.EXOMEM_TENANT_LOCK = "false";
        assert.equal(await lookup(), null);
        process.env.EXOMEM_TENANT_LOCK = "true";
        await ctx.pool.query(
          "UPDATE exomem_tenant_lock_home_notices SET occurred_at = now() - interval '73 hours'"
        );
        assert.equal(await lookup(), null);
      });
    });
  }
);
