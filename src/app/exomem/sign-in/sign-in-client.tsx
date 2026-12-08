"use client";

import { useEffect, useRef, useState } from "react";
import { appPagePathHere, takeFragmentToken } from "@/lib/exomem-hosted/hosted-browser";
import { cloudDownloadReturnPath } from "@/lib/exomem/cloud-download-return";
import { failureCopy } from "../_journey/copy";
import { JourneyPage } from "../_journey/JourneyPage";
import { StartFlow } from "../_journey/start-flow";
import type { PasskeyAvailability } from "../_factors/availability";

/**
 * "Start with your email". Sign-in emails carry a code and no link, so this page only asks for
 * the email. An email sent before the move can still open it with a link token in the fragment:
 * the page takes the token out of the address bar, redeems nothing, and asks for the email again.
 */
export default function SignInClient({
  existingSessionDestination,
  returnTo = null,
  reviewerEnabled,
  statusPageUrl,
  passkeys,
}: {
  existingSessionDestination: "/exomem/home" | null;
  /** A download path the page admitted; each follow admits it again before it wins. */
  returnTo?: string | null;
  reviewerEnabled: boolean;
  statusPageUrl: string;
  passkeys: PasskeyAvailability;
}) {
  const started = useRef(false);
  const [mode, setMode] = useState<"checking" | "form" | "retired">("checking");
  // A link pasted into the open tab changes only the fragment; the form starts again with the notice.
  const [retiredLinks, setRetiredLinks] = useState(0);

  useEffect(() => {
    const takeRetiredLink = () => {
      if (!takeFragmentToken()) return false;
      setMode("retired");
      setRetiredLinks((count) => count + 1);
      return true;
    };
    if (!started.current) {
      started.current = true;
      // A signed-in browser goes Home, old link or not: the link would redeem nothing either way —
      // unless a download link brought it here, whose admitted path sends it to the file instead.
      if (existingSessionDestination) {
        takeFragmentToken();
        const download =
          returnTo === null ? null : cloudDownloadReturnPath(returnTo, window.location.origin);
        window.location.replace(download ?? appPagePathHere(existingSessionDestination));
      } else if (!takeRetiredLink()) setMode("form");
    }
    window.addEventListener("hashchange", takeRetiredLink);
    return () => window.removeEventListener("hashchange", takeRetiredLink);
  }, [existingSessionDestination, returnTo]);

  if (mode === "checking") return <JourneyPage kind="hold" stepKey="checking" />;
  return (
    <StartFlow
      key={retiredLinks}
      focusHeading={mode === "retired"}
      context={{ kind: "web" }}
      reviewerEnabled={reviewerEnabled}
      statusPageUrl={statusPageUrl}
      frame={{}}
      passkeys={passkeys}
      returnTo={returnTo}
      notice={mode === "retired" ? { text: failureCopy.linkRetired, attention: true } : null}
    />
  );
}
