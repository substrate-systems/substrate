import type { Metadata } from "next";
import { cannotStartCopy } from "../../_journey/copy";
import { JourneyPage } from "../../_journey/JourneyPage";
import { StepHeading } from "../../_journey/parts";

export const metadata: Metadata = {
  title: "Authorize Evermatter",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

/**
 * Where the authorization endpoint sends an app that opens by its own address scheme when its
 * request fails before consent. Nothing about the request is shown: none of it can be trusted.
 */
export default function CannotStartPage() {
  return (
    <JourneyPage kind="stop" stepKey="cannot-start">
      <StepHeading title={cannotStartCopy.title} lede={cannotStartCopy.lede} />
    </JourneyPage>
  );
}
