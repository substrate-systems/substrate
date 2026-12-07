import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { ExomemPublicPage } from "../public-page";

export const metadata = buildExomemMetadata({
  title: "Evermatter Cloud Support",
  description:
    "Setup, account, privacy, and incident support for Evermatter Cloud — how to reach Substrate Systems OÜ, and what to include so an access or service issue can be resolved quickly.",
  path: "/exomem/support",
});

export default function ExomemSupportPage() {
  return (
    <ExomemPublicPage title="Evermatter Cloud support" eyebrow="Subscriber support">
      <p>
        For access, setup, privacy, or service issues, email{" "}
        <a href="mailto:founder@substratesystems.io">founder@substratesystems.io</a> with a short
        description and any non-sensitive error or request reference. You can also report a
        reproducible public-client problem in the{" "}
        <a href="https://github.com/substrate-systems/evermatter/issues">
          Evermatter issue tracker
        </a>
        . Do not send knowledge content, access tokens, invite links, private connection URLs, or
        screenshots containing them.
      </p>
      <h2>Before writing</h2>
      <p>
        Confirm that you are using the approved client entry and have completed the OAuth sign-in.
        If a client cannot connect, include the time, client name, and a content-free error code. We
        will never ask you to paste a token or manually edit a tenant connection URL.
      </p>
      <p>
        For privacy, export, or deletion requests, use the same address. The service is
        capacity-limited; account recovery and support require verification of the account owner.
      </p>
      <h2>Security reports</h2>
      <p>
        Send suspected cross-tenant access, token exposure, or another security issue privately by
        email rather than opening a public issue. Include the client, approximate UTC time, and a
        content-free request reference if one is visible. We will never ask you to send a bearer
        token or another user&apos;s data.
      </p>
      <h2>Report content</h2>
      <p>
        Evermatter Cloud is a hosting service: it publishes nothing, and every saved item stays
        private to the account that saved it. To report content you believe is illegal under Article
        16 of the Digital Services Act, email{" "}
        <a href="mailto:founder@substratesystems.io">founder@substratesystems.io</a> with:
      </p>
      <ol>
        <li>why you believe the content is illegal;</li>
        <li>
          the exact location (URL) of the content and, if you know it, the account that holds it;
        </li>
        <li>
          your name and email address — not required for reports of child sexual abuse material;
        </li>
        <li>
          a statement that you believe in good faith that the report is accurate and complete.
        </li>
      </ol>
      <p>
        We confirm receipt to the sender. If the notice does not identify the account that holds the
        item, we tell the sender that we cannot locate it; our operators do not search other
        people&apos;s accounts. Otherwise we ask the account holder to remove the item. If the
        holder does not act and the notice is substantiated, we delete that one item and send the
        account holder a statement of reasons. We then tell the sender our decision.
      </p>
    </ExomemPublicPage>
  );
}
