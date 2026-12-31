import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { appPagePathOn } from "@/lib/exomem-hosted/public-origin";
import { RecoveryHome } from "../_factors/recovery-home";
import { statusPageUrl } from "@/lib/exomem-hosted/status-page-url";
import { homeEntry } from "./home-entry";
import Overview from "./home-overview";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Your Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default async function ExomemHomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const returned = (await searchParams)._ptxn;
  if (typeof returned === "string") {
    const setup = `/exomem/setup?_ptxn=${encodeURIComponent(returned)}`;
    redirect(appPagePathOn((await headers()).get("host"), setup));
  }
  const session = await homeEntry();
  return session.kind === "recovery" ? (
    <RecoveryHome statusPageUrl={statusPageUrl()} />
  ) : (
    <Overview />
  );
}
