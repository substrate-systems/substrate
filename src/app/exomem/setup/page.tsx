import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { loadExomemAccountView } from "@/lib/exomem-hosted/account-view";
import { CLIENT_PLATFORM_LISTING_URLS } from "@/lib/exomem-hosted/client-platforms";
import { ownerBillingSummary } from "@/lib/exomem-hosted/billing-account";
import { exomemCloudMcpUrlOrNull } from "@/lib/exomem-hosted/cloud-config";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { getOwnerCloudStatus } from "@/lib/exomem-hosted/cloud-status";
import { connectorSettingsUrl } from "@/lib/exomem-hosted/consent-view";
import { findExomemSessionByDigest } from "@/lib/exomem-hosted/db";
import { exomemCheckoutPriceId } from "@/lib/exomem-hosted/paddle-config";
import { appPagePathOn } from "@/lib/exomem-hosted/public-origin";
import { marketplaceReviewerAccessEnabled } from "@/lib/exomem-hosted/reviewer-access";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import { renamedValue, SESSION_COOKIE } from "@/lib/exomem-hosted/renamed-cookies";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { passkeyAvailability } from "../_factors/availability";
import { CHECKOUT_RETURN_PARAM } from "@/lib/paddle-transaction-id";
import SetupClient, { type SetupFacts } from "./setup-client";
import { belongsOnHome, setupScreen } from "./setup-screen";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Set up Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

async function setupFacts(
  sessionCookie: string | undefined,
  returnedTransactionId: string | undefined,
  onTrial: boolean
): Promise<SetupFacts | "home" | null> {
  const digest = sessionCookie ? tokenDigest(sessionCookie) : null;
  if (!digest) return null;
  const session = await findExomemSessionByDigest(digest);
  if (!session) return null;
  const [account, status, billing] = await Promise.all([
    loadExomemAccountView(session),
    getOwnerCloudStatus(session.tenantId),
    ownerBillingSummary(session.userId, session.tenantId),
  ]);
  const screen = setupScreen(account.step, status.state);
  if (!screen) return null;
  if (belongsOnHome(screen, status, returnedTransactionId !== undefined)) return "home";
  return {
    screen,
    email: account.email,
    tenantId: session.tenantId,
    keptUntil: account.keptUntil,
    supportReference: account.supportReference,
    // The address an app without the plugin pastes (deviation (h)); unconfigured is a visible gap.
    mcpAddress: exomemCloudMcpUrlOrNull(),
    // Reconnection returns to client settings, while initial installation can use a public listing.
    settings: {
      claude: connectorSettingsUrl("claude", false).value,
      openai: connectorSettingsUrl("openai", false).value,
    },
    listings: { openai: CLIENT_PLATFORM_LISTING_URLS.openai },
    reviewerEnabled: marketplaceReviewerAccessEnabled(),
    passkeys: passkeyAvailability(onTrial),
    priceId: exomemCheckoutPriceId(),
    friendOffer: account.plan.friendPrice,
    exportOffered: cloudExportsEnabled(),
    checkoutAvailable: billing.checkoutAvailable,
    placeReleased: billing.placeReleased,
    confirmingTransactionId: billing.confirmingTransactionId,
    paidPlan: account.plan.source === "paddle",
    returnedTransactionId,
  };
}

/** The web journey after sign-in: subscribe, then add Exomem to an assistant. */
export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const cookieStore = await cookies();
  const query = await searchParams;
  const returned = query._ptxn ?? query[CHECKOUT_RETURN_PARAM];
  const facts = await setupFacts(
    renamedValue(SESSION_COOKIE, (name) => cookieStore.get(name)?.value) ?? undefined,
    typeof returned === "string" ? returned : undefined,
    query.passkey === "trial"
  );
  const host = (await headers()).get("host");
  if (!facts) redirect(appPagePathOn(host, "/exomem/sign-in"));
  if (facts === "home") redirect(appPagePathOn(host, "/exomem/home"));
  return <SetupClient facts={facts} statusPageUrl={statusPageUrl()} />;
}
