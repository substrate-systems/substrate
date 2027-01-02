/**
 * Admits the invitation that a browser holds the link or the sign-in code of, and says where the
 * browser goes next. The link's route and the code's route both call this one function, so a
 * correct code does exactly what opening the link in the same browser does.
 */

import {
  admitFirstCloudOAuthInviteAtomic,
  redeemCloudInviteByDigest,
  type CloudInviteRedemptionOptions,
} from "./cloud-admission";
import {
  authorizationRedirect,
  mintContinuationCode,
  oauthConsentPath,
  type OAuthContinuation,
} from "./oauth-continuity";
import type { SigningInBrowser } from "./recorded-browsers";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";

/** The journey's "Add Exomem to your assistant" step, where a paid start continues. */
const PAID_WEB_DESTINATION = "/exomem/setup";

export type AdmittedInvite = {
  tenantId: string;
  session: Pick<SessionMaterial, "sessionToken" | "csrfToken" | "expiresAt">;
  /** An app's authorization redirect, the consent page, `/exomem/setup` or `/exomem/home`. */
  destination: string;
  /** True when the invitation was admitted through an app's request. */
  viaOAuth: boolean;
  /** True when that request is used up and the browser's request cookies end. */
  connected: boolean;
};

/**
 * `oauth` is the live app request of the window, when it has one: the invitation is then
 * admitted through it, and a covered invitation also gets its grant and authorization code. A
 * paid invitation is admitted without a code; the consent page continues at checkout.
 * Returns null when the invitation is not live.
 */
export async function admitInviteForBrowser(input: {
  inviteDigest: Buffer;
  oauth: {
    transaction: string;
    transactionDigest: Buffer;
    continuation: OAuthContinuation;
  } | null;
  options: CloudInviteRedemptionOptions & { browser: SigningInBrowser };
}): Promise<AdmittedInvite | null> {
  const { inviteDigest, oauth, options } = input;
  if (oauth) {
    const session = mintSessionMaterial();
    const code = mintContinuationCode(oauth.continuation);
    const admitted = await admitFirstCloudOAuthInviteAtomic({
      inviteDigest,
      transactionDigest: oauth.transactionDigest,
      sessionDigest: session.sessionDigest,
      csrfDigest: session.csrfDigest,
      sessionExpiresAt: session.expiresAt,
      codeDigest: code.codeDigest,
      codeExpiresAt: code.codeExpiresAt,
      ...options,
    });
    if (!admitted) return null;
    const connected = admitted.grantId !== null;
    return {
      tenantId: admitted.tenantId,
      session,
      destination: connected
        ? authorizationRedirect(oauth.continuation, code.code)
        : oauthConsentPath(oauth.transaction),
      viaOAuth: true,
      connected,
    };
  }
  const redeemed = await redeemCloudInviteByDigest(inviteDigest, options);
  if (!redeemed) return null;
  return {
    tenantId: redeemed.tenantId,
    session: redeemed,
    destination: redeemed.paid ? PAID_WEB_DESTINATION : "/exomem/home",
    viaOAuth: false,
    connected: false,
  };
}
