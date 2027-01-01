import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../../_factors/recovery-home";
import { isId } from "../../collection-view";
import { homeEntry, collectionsOpen } from "../../home-entry";
import OnePlan from "../../home-plan";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Plans · Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function OnePlanPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await homeEntry();
  if (!collectionsOpen(session) || !isId(id)) notFound();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <OnePlan key={id} id={id} />
  );
}
