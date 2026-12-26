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
          the exact location (URL) of the content and the account that holds it; we cannot act on a
          notice that does not name the account, except for the police path described below;
        </li>
        <li>
          your name and email address — not required for reports of offences under Articles 3 to 7
          of Directive 2011/93/EU (child sexual abuse and exploitation);
        </li>
        <li>
          a statement that you believe in good faith that the report is accurate and complete.
        </li>
      </ol>
      <p>
        We confirm receipt to the sender. If the notice does not identify the account that holds the
        item, we tell the sender that we cannot locate it, except for the reports below that we pass
        to the police; our operators do not search other people&apos;s accounts.
      </p>
      <p>
        Reports of offences under Articles 3 to 7 of Directive 2011/93/EU, or of a threat to
        someone&apos;s life or safety, take a faster path. We disable access to the item at once,
        keep it for the authorities, and report it to the authorities of the Member State concerned,
        or to the Estonian Police and Border Guard Board when that state is unclear. We do not
        contact the account holder first; if the report does not name the account, we pass the
        report to the police.
      </p>
      <p>
        For every other notice, we first check that it is substantiated. If it is, we write to the
        account holder. Where Evermatter can remove the item on its own, we ask the holder to do
        that within 72 hours. An item under Sources or Evidence can&apos;t be removed on its own
        yet. For such an item, and if the holder does not act in time, we stop access to the account
        where the law requires it, until the item can be removed. We send the holder a statement of
        reasons. We then tell the sender our decision and how to contest it: reply to the contact
        address, or go to court.
      </p>
    </ExomemPublicPage>
  );
}
