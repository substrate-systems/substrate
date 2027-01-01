import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../_factors/recovery-home";
import { homeEntry, collectionsOpen } from "../home-entry";
import Collections from "../home-collections";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Collections · Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function CollectionsPage() {
  const session = await homeEntry();
  if (!collectionsOpen(session)) notFound();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <Collections />
  );
}
