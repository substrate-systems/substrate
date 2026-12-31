import type { Metadata } from "next";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../_factors/recovery-home";
import SettingsPage from "../home-settings";
import { homeEntry } from "../home-entry";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Settings · Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function HomeSettingsPage() {
  // Client navigation does not run the layout again, so each page of Home asks for itself.
  const session = await homeEntry();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <SettingsPage />
  );
}
