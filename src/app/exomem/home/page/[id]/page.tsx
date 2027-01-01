import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../../_factors/recovery-home";
import { homeEntry, libraryOpen } from "../../home-entry";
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
  const session = await homeEntry();
  if (!libraryOpen(session) || pageRef(id) === null) notFound();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <OnePage key={id} id={id} />
  );
}
