import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { RecoveryHome } from "../../../../_factors/recovery-home";
import { isId } from "../../../collection-view";
import { homeEntry, collectionsOpen } from "../../../home-entry";
import OneRow from "../../../home-collection-row";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Collections · Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function OneRowPage({
  params,
}: {
  params: Promise<{ id: string; row: string }>;
}) {
  const { id, row } = await params;
  const session = await homeEntry();
  if (!collectionsOpen(session) || !isId(id) || !isId(row)) notFound();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <OneRow key={row} of="collections" id={id} row={row} />
  );
}
