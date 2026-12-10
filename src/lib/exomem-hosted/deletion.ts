import { randomBytes as nodeRandomBytes } from "node:crypto";
import { sendTransactionalEmail } from "@/lib/brevo";
import { EXOMEM_SENDER } from "@/lib/exomem-hosted/mail-sender";
import { renderExomemDeletionEmail } from "@/lib/email-templates/exomem-access";
import { finishCloudAccountDeletion } from "./cloud-deletion-finish";
import { reconcileCloudCellDesiredState } from "./cloud-lifecycle";
import { keysSideRecords, type CeremonyProof } from "./ceremony-proof";
import {
  consumeDeletionConfirmationAtomic,
  createDeletionConfirmationToken,
  markAccessTokenDelivered,
  markAccessTokenDeliveryFailed,
  withExomemTransaction,
  type ExomemSql,
} from "./db";
import { exomemErrors } from "./errors";
import {
  exomemPublicBaseUrlFromEnv,
  exomemPublicFragmentUrl,
  parseExomemPublicBaseUrl,
} from "./public-origin";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";
import { generateExternalToken, tokenDigest, type RandomBytesSource } from "./security";
import { tenantLockEnabled } from "./tenant-lock-switch";
import { authorizeLockedCellOperation } from "./tenant-lock-waits";

const DELETION_CONFIRMATION_TTL_MS = 15 * 60 * 1000;

export type DeletionDependencies = {
  now: () => Date;
  randomBytes: RandomBytesSource;
  publicBaseUrl: string;
  takeRateLimit: typeof takeExomemRateLimit;
  createToken: typeof createDeletionConfirmationToken;
  markDelivered: typeof markAccessTokenDelivered;
  markFailed: typeof markAccessTokenDeliveryFailed;
  consume: typeof consumeDeletionConfirmationAtomic;
  reconcileCloud: (tenantId: string) => Promise<unknown>;
  finishCloud: (tenantId: string) => Promise<unknown>;
  sendEmail: typeof sendTransactionalEmail;
};

function defaults(): DeletionDependencies {
  return {
    now: () => new Date(),
    randomBytes: nodeRandomBytes,
    publicBaseUrl: exomemPublicBaseUrlFromEnv(),
    takeRateLimit: takeExomemRateLimit,
    createToken: createDeletionConfirmationToken,
    markDelivered: markAccessTokenDelivered,
    markFailed: markAccessTokenDeliveryFailed,
    consume: consumeDeletionConfirmationAtomic,
    reconcileCloud: (tenantId) => reconcileCloudCellDesiredState(tenantId),
    finishCloud: (tenantId) => finishCloudAccountDeletion(tenantId),
    sendEmail: sendTransactionalEmail,
  };
}

function withDefaults(dependencies?: Partial<DeletionDependencies>): DeletionDependencies {
  return { ...defaults(), ...dependencies };
}

export async function requestDeletionConfirmation(
  session: { userId: string; tenantId: string },
  dependencies?: Partial<DeletionDependencies>
): Promise<{ delivery: "sent"; expiresAt: Date }> {
  const deps = withDefaults(dependencies);
  const publicBaseUrl = parseExomemPublicBaseUrl(deps.publicBaseUrl);
  const allowed = await deps.takeRateLimit(
    EXOMEM_RATE_LIMITS.deletionConfirmation,
    session.tenantId
  );
  if (!allowed) throw exomemErrors.rateLimited();

  const token = generateExternalToken(deps.randomBytes);
  const digest = tokenDigest(token);
  if (!digest) throw exomemErrors.invalidRequest();
  const now = deps.now();
  const expiresAt = new Date(now.getTime() + DELETION_CONFIRMATION_TTL_MS);
  const created = await deps.createToken({
    userId: session.userId,
    tenantId: session.tenantId,
    tokenDigest: digest,
    expiresAt,
  });
  if (!created) throw exomemErrors.sessionInvalid();

  const rendered = renderExomemDeletionEmail({
    accessUrl: exomemPublicFragmentUrl(publicBaseUrl, "/exomem/delete", token),
    expiresAt,
    now,
    timeZone: created.timeZone,
    scheme: created.emailScheme,
    themeChoice: created.themeChoice,
  });
  let delivery: Awaited<ReturnType<typeof sendTransactionalEmail>>;
  try {
    delivery = await deps.sendEmail({
      to: created.emailNormalized,
      ...EXOMEM_SENDER,
      subject: rendered.subject,
      htmlContent: rendered.htmlContent,
      textContent: rendered.textContent,
    });
  } catch {
    delivery = { success: false };
  }
  if (!delivery.success) {
    await deps.markFailed(created.tokenId, "EMAIL_DELIVERY_UNAVAILABLE");
    throw exomemErrors.emailDeliveryUnavailable();
  }
  await deps.markDelivered(created.tokenId);
  return { delivery: "sent", expiresAt };
}

/**
 * Consumes the token in one transaction behind the tenant lock's gate: a locked cell is deleted
 * only under its `deleteLockedCell` ceremony or the tenant's matured `delete` wait. Any refusal
 * rolls the transaction back, so it consumes no email token.
 */
async function consumeBehindTenantLock(
  session: { id?: string; userId: string; tenantId: string; reviewerCredentialId?: string | null },
  input: { tokenDigest: Buffer; proof: CeremonyProof | null; totpCode: string | null },
  consume: DeletionDependencies["consume"]
): Promise<boolean> {
  return withExomemTransaction(async (tx: ExomemSql) => {
    if (await keysSideRecords.lockOn(tx, session.tenantId)) {
      // The proof binds the browser session; a caller without one cannot pass the gate.
      if (!session.id) throw exomemErrors.sessionInvalid();
      const { rows } = await tx`
        /* exomem:deletion-lock-active-cell */
        SELECT exomem_cloud_active_cell_id(${session.tenantId}::uuid) AS cell_id
      `;
      const cellId = rows[0]?.cell_id as string | null | undefined;
      if (!cellId) throw exomemErrors.tenantLockUnlockRequired();
      await authorizeLockedCellOperation(
        tx,
        {
          kind: "owner",
          sessionId: session.id,
          tenantId: session.tenantId,
          userId: session.userId,
          reviewer: Boolean(session.reviewerCredentialId),
        },
        {
          cellId,
          ceremony: "deleteLockedCell",
          args: {},
          wait: "delete",
          proof: input.proof,
          totpCode: input.totpCode,
        }
      );
    }
    const consumed = await consume(
      { userId: session.userId, tenantId: session.tenantId, tokenDigest: input.tokenDigest },
      tx
    );
    // Thrown inside the transaction, so a refused token leaves the gate's challenge and wait unspent.
    if (!consumed) throw exomemErrors.accessTokenInvalid();
    return true;
  });
}

export async function confirmDeletion(
  token: string,
  session: { id?: string; userId: string; tenantId: string; reviewerCredentialId?: string | null },
  dependencies?: Partial<DeletionDependencies>,
  lock: { proof: CeremonyProof | null; totpCode: string | null } = { proof: null, totpCode: null }
): Promise<{ state: "deletion_pending" }> {
  const deps = withDefaults(dependencies);
  const digest = tokenDigest(token);
  if (!digest) throw exomemErrors.accessTokenInvalid();
  // With the switch off the token is consumed exactly as before, outside any lock transaction.
  const consumed = tenantLockEnabled()
    ? await consumeBehindTenantLock(session, { tokenDigest: digest, ...lock }, deps.consume)
    : await deps.consume({
        userId: session.userId,
        tenantId: session.tenantId,
        tokenDigest: digest,
      });
  if (!consumed) throw exomemErrors.accessTokenInvalid();
  // The confirmed deletion reaches the tenant's cell row (and revokes its
  // consent) now, and the Cloud deletion finish then cancels billing and
  // scrubs the tenant. The periodic Cloud sweep is the backstop for both.
  await deps.reconcileCloud(session.tenantId).catch(() => undefined);
  await deps.finishCloud(session.tenantId).catch(() => undefined);
  return { state: "deletion_pending" };
}
