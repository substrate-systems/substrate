import type { Metadata } from "next";
import { headers } from "next/headers";
import { SourceOffer } from "@/components/exomem/SourceOffer";
import { getOwnerCloudHomeStatus } from "@/lib/exomem-hosted/cloud-status";
import { resolveExomemSession } from "@/lib/exomem-hosted/sessions";
import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { sourceCopy } from "../_journey/copy";
import { JourneyPage } from "../_journey/JourneyPage";
import { StepHeading } from "../_journey/parts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = buildExomemMetadata({
  title: `${sourceCopy.title} — Evermatter`,
  description: sourceCopy.description,
  path: "/exomem/source",
});

/** The release a signed-in owner's Evermatter runs; undefined without a session or an answer. */
async function ownRelease(): Promise<string | null | undefined> {
  const cookie = (await headers()).get("cookie");
  if (!cookie) return undefined;
  try {
    const { tenantId } = await resolveExomemSession(
      new Request("https://source.invalid/exomem/source", { headers: { cookie } })
    );
    return (await getOwnerCloudHomeStatus(tenantId)).runningRelease;
  } catch {
    return undefined;
  }
}

/** The whole source offer, which the foot of the flow pages links to. */
export default async function SourcePage() {
  const release = await ownRelease();
  return (
    <JourneyPage kind="stop" stepKey="source">
      <StepHeading title={sourceCopy.title} />
      <SourceOffer release={release} page />
    </JourneyPage>
  );
}
