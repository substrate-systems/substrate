import type { Metadata } from "next";
import { cookies } from "next/headers";
import { loadExomemAccountView } from "@/lib/exomem-hosted/account-view";
import { ownerBillingSummary } from "@/lib/exomem-hosted/billing-account";
import { displayNameClaimedByApp } from "@/lib/exomem-hosted/client-platforms";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { loadConsentView, type ConsentApp } from "@/lib/exomem-hosted/consent-view";
import { findExomemSessionByDigest } from "@/lib/exomem-hosted/db";
import { known, unknown } from "@/lib/exomem-hosted/known";
import { OAUTH_TRANSACTION_TTL_MS } from "@/lib/exomem-hosted/oauth-continuity";
import { exomemCheckoutPriceId } from "@/lib/exomem-hosted/paddle-config";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import {
  OAUTH_CONTINUITY_COOKIE,
  OAUTH_FORM_NONCE_COOKIE,
  renamedValue,
  SESSION_COOKIE,
} from "@/lib/exomem-hosted/renamed-cookies";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { passkeyAvailability } from "../_factors/availability";
import AuthorizeClient, { type AccountFacts, type RequestApp } from "./authorize-client";
import { consentScreen } from "./consent-screen";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Authorize Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

const NOT_SIGNED_IN: AccountFacts = {
  tenantId: null,
  readOnlyUntil: unknown("not_signed_in"),
  keptUntil: unknown("not_signed_in"),
  supportReference: unknown("not_signed_in"),
  friendOffer: null,
  checkoutAvailable: false,
  placeReleased: false,
  confirmingTransactionId: null,
};

// The consent view does not carry these yet (its fields say `not_computed`); the
// account view computes them from stored data for the same signed-in session.
async function accountFacts(sessionCookie: string | undefined): Promise<AccountFacts> {
  const digest = sessionCookie ? tokenDigest(sessionCookie) : null;
  if (!digest) return NOT_SIGNED_IN;
  try {
    const session = await findExomemSessionByDigest(digest);
    if (!session) return NOT_SIGNED_IN;
    const [account, billing] = await Promise.all([
      loadExomemAccountView(session),
      ownerBillingSummary(session.userId, session.tenantId),
    ]);
    return {
      tenantId: session.tenantId,
      readOnlyUntil: account.readOnlyUntil,
      keptUntil: account.keptUntil,
      supportReference: known(account.supportReference),
      friendOffer: account.plan.friendPrice,
      checkoutAvailable: billing.checkoutAvailable,
      placeReleased: billing.placeReleased,
      confirmingTransactionId: billing.confirmingTransactionId,
    };
  } catch {
    // A storage failure is a visible unknown, never a guessed date.
    return {
      tenantId: null,
      readOnlyUntil: unknown("unavailable"),
      keptUntil: unknown("unavailable"),
      supportReference: unknown("unavailable"),
      friendOffer: null,
      checkoutAvailable: false,
      placeReleased: false,
      confirmingTransactionId: null,
    };
  }
}

function requestApp(app: ConsentApp): RequestApp {
  return {
    displayName: app.displayName,
    nameClaimedByApp: displayNameClaimedByApp(app.displayNameSource),
    platform: app.platform,
    loopback: app.loopback,
    redirectHost: app.redirectHost,
    ownScheme: app.ownScheme,
    vouchedHost: app.vouchedHost,
  };
}

/** "10 minutes", from the request lifetime the server enforces. */
function requestLife(): string {
  return `${Math.round(OAUTH_TRANSACTION_TTL_MS / 60_000)} minutes`;
}

export default async function ExomemAuthorizePage({
  searchParams,
}: {
  searchParams: Promise<{ confirmation?: string; passkey?: string }>;
}) {
  const cookieStore = await cookies();
  const query = await searchParams;
  const read = (name: string) => cookieStore.get(name)?.value;
  const sessionCookie = renamedValue(SESSION_COOKIE, read) ?? undefined;
  const view = await loadConsentView({
    confirmation: query.confirmation,
    transactionCookie: renamedValue(OAUTH_CONTINUITY_COOKIE, read) ?? undefined,
    formNonceCookie: renamedValue(OAUTH_FORM_NONCE_COOKIE, read) ?? undefined,
    sessionCookie,
  });
  const screen = consentScreen(view);
  if (view.step === "expired") {
    return (
      <AuthorizeClient
        screen={screen}
        request={null}
        expiredApp={view.app ? requestApp(view.app) : null}
        requestLife={requestLife()}
        statusPageUrl={statusPageUrl()}
      />
    );
  }
  return (
    <AuthorizeClient
      screen={screen}
      request={{
        app: requestApp(view.app),
        scopes: view.scopes,
        email: view.signedInEmail,
        alreadyConnected: view.alreadyConnected,
        firstStart: view.firstStart,
        confirmation: view.confirmation,
        nonce: view.nonce,
        reviewerEnabled: view.reviewerEnabled,
        passkeys: passkeyAvailability(query.passkey === "trial"),
        connectorSettingsUrl: view.connectorSettingsUrl.value,
        account: view.signedInEmail ? await accountFacts(sessionCookie) : NOT_SIGNED_IN,
        priceId: exomemCheckoutPriceId(),
        exportOffered: cloudExportsEnabled(),
      }}
      requestLife={requestLife()}
      statusPageUrl={statusPageUrl()}
    />
  );
}
