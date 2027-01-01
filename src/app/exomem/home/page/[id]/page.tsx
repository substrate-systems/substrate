import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cloudLibraryEnabled } from "@/lib/exomem-hosted/cloud-library";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../../_factors/recovery-home";
import { homeEntry } from "../../home-entry";
import OnePage from "../../home-library-page";
import { pageRef } from "../../library-kinds";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Library · Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function OneSavedPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!cloudLibraryEnabled() || pageRef(id) === null) notFound();
  const session = await homeEntry();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <OnePage key={id} id={id} />
  );
}
