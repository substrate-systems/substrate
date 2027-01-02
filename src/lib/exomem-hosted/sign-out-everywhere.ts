/** "Sign out everywhere" in Home's settings (the OpenSpec change `email-owner-on-new-browser`). */

import { withExomemTransaction } from "./db";
import {
  forgetOtherBrowsers,
  replaceBrowserToken,
  type SigningInBrowser,
} from "./recorded-browsers";
import type { ExomemSessionContext } from "./sessions";
import { keepOnlySession, lockFactorAccount } from "./sign-in-factor-state";

/**
 * Ends everything that signs somebody in to the account or is about to: every owner session, the
 * asking one too, app approvals that no app has exchanged, unused emailed codes, second steps in
 * progress and a pending change of the address. It forgets every recorded browser except the one
 * that asks, and that one gets a new token, which the caller sets in its cookie.
 *
 * All of it runs in one transaction under the account's row lock. A sign-in, a consent and a code
 * exchange take that lock too, so each one finishes before this and ends here, or finds its code
 * or its session ended. Connected apps keep their access.
 */
export async function signOutEverywhere(
  session: ExomemSessionContext,
  browser: Pick<SigningInBrowser, "token">
): Promise<{ browserToken: string }> {
  const { tenantId } = session;
  return withExomemTransaction(async (tx) => {
    // Refuses a reviewer, and a session that ended while this request waited for the lock.
    await lockFactorAccount(tx, {
      kind: "owner",
      sessionId: session.id,
      tenantId,
      userId: session.userId,
      reviewer: Boolean(session.reviewerCredentialId),
    });
    await keepOnlySession(tx, tenantId, null);
    await tx`
      /* exomem:void-emailed-codes */
      UPDATE exomem_tenants
      SET magic_link_generation = magic_link_generation + 1, updated_at = now()
      WHERE id = ${tenantId}::uuid
    `;
    await tx`
      /* exomem:sign-out-everywhere-drop-pending */
      DELETE FROM exomem_sign_in_pending WHERE tenant_id = ${tenantId}::uuid
    `;
    await tx`
      /* exomem:sign-out-everywhere-drop-email-change */
      DELETE FROM exomem_email_changes WHERE tenant_id = ${tenantId}::uuid
    `;
    await forgetOtherBrowsers(tx, tenantId, browser);
    return { browserToken: await replaceBrowserToken(tx, tenantId, browser) };
  });
}
