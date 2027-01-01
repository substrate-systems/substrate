import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cloudLibraryEnabled } from "@/lib/exomem-hosted/cloud-library";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../../_factors/recovery-home";
import { homeEntry } from "../../home-entry";
import LibraryKind from "../../home-library-kind";
import { kindAt } from "../../library-kinds";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Library · Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function LibraryKindPage({ params }: { params: Promise<{ kind: string[] }> }) {
  const { kind } = await params;
  if (!cloudLibraryEnabled() || kindAt(kind) === null) notFound();
  const session = await homeEntry();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <LibraryKind address={kind} />
  );
}
