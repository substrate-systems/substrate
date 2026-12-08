"use client";

import { useEffect, useRef, useState } from "react";
import { appPagePathHere, takeFragmentToken } from "@/lib/exomem-hosted/hosted-browser";
import { cloudDownloadReturnPath } from "@/lib/exomem/cloud-download-return";
import { failureCopy } from "../_journey/copy";
import { saveSignInReturn, storedSignInReturn } from "../_journey/sign-in-return-store";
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
  // The admitted return, from the page's parameter or — once the URL was stripped — from
  // this tab's storage.
  const [carriedReturn, setCarriedReturn] = useState<string | null>(returnTo);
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
        const download = returnTo === null ? null : cloudDownloadReturnPath(returnTo);
        window.location.replace(download ?? appPagePathHere(existingSessionDestination));
      } else {
        // `return` carries a vault path and the Turnstile script on this page can read the
        // URL it loads under: the admitted path lives in this tab's storage, the widget's
        // mount strips the parameter before its script is added, and a reload re-admits
        // the stored path here so the return survives it.
        if (returnTo !== null) saveSignInReturn(returnTo);
        setCarriedReturn(returnTo ?? storedSignInReturn());
        if (!takeRetiredLink()) setMode("form");
      }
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
      returnTo={carriedReturn}
      notice={mode === "retired" ? { text: failureCopy.linkRetired, attention: true } : null}
    />
  );
}
