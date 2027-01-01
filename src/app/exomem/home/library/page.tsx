import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cloudLibraryEnabled } from "@/lib/exomem-hosted/cloud-library";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../_factors/recovery-home";
import { homeEntry } from "../home-entry";
import Library from "../home-library";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Library · Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function LibraryPage() {
  if (!cloudLibraryEnabled()) notFound();
  const session = await homeEntry();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <Library />
  );
}
