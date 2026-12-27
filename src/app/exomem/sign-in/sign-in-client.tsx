"use client";

import { useEffect, useRef, useState } from "react";
import { appPagePathHere, takeFragmentToken } from "@/lib/exomem-hosted/hosted-browser";
import { failureCopy } from "../_journey/copy";
import { JourneyPage } from "../_journey/JourneyPage";
import { StartFlow } from "../_journey/start-flow";
import { takeHandedOverAddress } from "../_journey/start-handover";
import type { PasskeyAvailability } from "../_factors/availability";

/**
 * "Start with your email". Sign-in emails carry a code and no link, so this page only asks for
 * the email. An email sent before the move can still open it with a link token in the fragment:
 * the page takes the token out of the address bar, redeems nothing, and asks for the email again.
 * An address typed on the landing page arrives in this tab's storage, and only this page takes it.
 */
export default function SignInClient({
  existingSessionDestination,
  reviewerEnabled,
  statusPageUrl,
  passkeys,
}: {
  existingSessionDestination: "/exomem/home" | null;
  reviewerEnabled: boolean;
  statusPageUrl: string;
  passkeys: PasskeyAvailability;
}) {
  const started = useRef(false);
  const [mode, setMode] = useState<"checking" | "form" | "retired">("checking");
  // A link pasted into the open tab changes only the fragment; the form starts again with the notice.
  const [retiredLinks, setRetiredLinks] = useState(0);
  const [handedAddress, setHandedAddress] = useState<string | null>(null);

  useEffect(() => {
    const takeRetiredLink = () => {
      if (!takeFragmentToken()) return false;
      setMode("retired");
      setHandedAddress(null);
      setRetiredLinks((count) => count + 1);
      return true;
    };
    if (!started.current) {
      started.current = true;
      const address = takeHandedOverAddress();
      // A signed-in browser goes Home, old link or not: the link would redeem nothing either way.
      // A download link it came from is the server's branch above the client (page.tsx).
      if (existingSessionDestination) {
        takeFragmentToken();
        window.location.replace(appPagePathHere(existingSessionDestination));
      } else {
        if (!takeRetiredLink()) {
          setHandedAddress(address);
          setMode("form");
        }
      }
    }
    window.addEventListener("hashchange", takeRetiredLink);
    return () => window.removeEventListener("hashchange", takeRetiredLink);
  }, [existingSessionDestination]);

  if (mode === "checking") return <JourneyPage kind="hold" stepKey="checking" />;
  return (
    <StartFlow
      key={retiredLinks}
      focusHeading={mode === "retired"}
      handedAddress={handedAddress}
      context={{ kind: "web" }}
      reviewerEnabled={reviewerEnabled}
      statusPageUrl={statusPageUrl}
      frame={{}}
      passkeys={passkeys}
      notice={mode === "retired" ? { text: failureCopy.linkRetired, attention: true } : null}
    />
  );
}
