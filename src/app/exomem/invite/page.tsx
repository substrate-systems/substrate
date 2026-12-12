import type { Metadata } from "next";
import { passkeyAvailability } from "../_factors/availability";
import InviteClient from "./invite-client";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Accept your Evermatter invitation",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default function InvitePage() {
  return <InviteClient passkeysHere={passkeyAvailability().here} />;
}
