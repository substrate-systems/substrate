import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NO_KEYS_SIDE_RECORDS } from "@/lib/exomem-hosted/ceremony-proof";
import ResetClient from "./reset-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const metadata: Metadata = {
  title: "Cancel your Evermatter sign-in reset",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

// The keys side's records (its lock state) do not exist in this repository yet: no reset can
// exist before they are wired, so the whole cancel surface answers 404 until then.
const records = NO_KEYS_SIDE_RECORDS;

export default function ResetPage() {
  if (!records.wired) notFound();
  return <ResetClient />;
}
