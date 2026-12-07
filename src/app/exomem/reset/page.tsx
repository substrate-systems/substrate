import type { Metadata } from "next";
import ResetClient from "./reset-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const metadata: Metadata = {
  title: "Cancel your Evermatter sign-in reset",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default function ResetPage() {
  return <ResetClient />;
}
