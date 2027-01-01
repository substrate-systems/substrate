"use client";

import { useEffect, useState } from "react";
import { appPagePathHere, takeFragmentToken } from "@/lib/exomem-hosted/hosted-browser";
import { isSignInPath } from "@/lib/exomem-hosted/privacy";
import { failureCopy } from "../../_journey/copy";
import { JourneyPage } from "../../_journey/JourneyPage";
import { StartFlow } from "../../_journey/start-flow";
import { forgetHandedOverAddress, handedOverAddress } from "../../_journey/start-handover";
import { useHydrated } from "../../_journey/use-hydrated";
import type { PasskeyAvailability } from "../../_factors/availability";

type SignInProps = {
  reviewerEnabled: boolean;
  statusPageUrl: string;
  passkeys: PasskeyAvailability;
};

/**
 * "Start with your email". Sign-in emails carry a code and no link, so this page only asks for
 * the email. An email sent before the move can still open it with a link token in the fragment:
 * the page takes the token out of the address bar, redeems nothing, and asks for the email again.
 */
export default function SignInClient({
  existingSessionDestination,
  ...page
}: SignInProps & { existingSessionDestination: "/exomem/home" | null }) {
  const hydrated = useHydrated();
  useEffect(() => {
    if (!existingSessionDestination) return;
    // A signed-in browser goes Home, old link or not: the link would redeem nothing either way.
    // A download link it came from is the server's branch above the client (page.tsx).
    forgetHandedOverAddress();
    if (window.location.hash) takeFragmentToken();
    window.location.replace(appPagePathHere(existingSessionDestination));
  }, [existingSessionDestination]);
  // What the page opens with stands in the browser alone: in the fragment and in this tab's storage.
  if (!hydrated || existingSessionDestination)
    return <JourneyPage kind="hold" stepKey="checking" />;
  return <SignIn {...page} />;
}

/**
 * Whether the address bar holds a retired link's token. The router writes the address only once the
 * page is there: while it renders after another page, the fragment can name a part of that one.
 */
const linkOpened = () => isSignInPath(window.location.pathname) && window.location.hash.length > 1;

function SignIn(page: SignInProps) {
  // A link pasted into the open tab changes only the fragment; the form starts again with the notice.
  const [retiredLinks, setRetiredLinks] = useState(() => Number(linkOpened()));
  // An address typed on the landing: its first picture here is the code step.
  const [handedAddress] = useState(handedOverAddress);

  useEffect(() => {
    // Read once: a reload must not send again.
    forgetHandedOverAddress();
    if (linkOpened()) takeFragmentToken();
    const takeRetiredLink = () => {
      if (!linkOpened()) return;
      takeFragmentToken();
      setRetiredLinks((count) => count + 1);
    };
    window.addEventListener("hashchange", takeRetiredLink);
    return () => window.removeEventListener("hashchange", takeRetiredLink);
  }, []);

  return (
    <StartFlow
      key={retiredLinks}
      focusHeading={retiredLinks > 0}
      handedAddress={retiredLinks ? null : handedAddress}
      context={{ kind: "web" }}
      frame={{}}
      notice={retiredLinks ? { text: failureCopy.linkRetired, attention: true } : null}
      {...page}
    />
  );
}
