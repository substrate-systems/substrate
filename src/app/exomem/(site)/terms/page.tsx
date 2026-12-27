import { productHref } from "@/lib/exomem/product-href";
import Link from "next/link";
import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { ExomemPublicPage } from "../public-page";
import { ContactAddress } from "../../reading/ContactAddress";
import { Section } from "../../reading/Section";
import { SHORT_LINES_NOTE } from "../../reading/short-lines";
import { GIST, TERMS_SUMMARY } from "./summary";

export const metadata = buildExomemMetadata({
  title: "Evermatter Cloud Terms of Service",
  description:
    "The agreement between you and Substrate Systems OÜ for an Evermatter Cloud subscription. The Evermatter software remains governed by the licence in its own repository.",
  path: "/exomem/terms",
});

export default function ExomemTermsPage() {
  return (
    <ExomemPublicPage
      title="Terms"
      note="Revised 28 December 2026"
      drawing={{ summary: TERMS_SUMMARY }}
      start={
        <div data-prose>
          <p>
            These terms are an agreement between you and Substrate Systems OÜ (Estonian registry
            code 17394552), Siidisaba tn 13/2-14, 11311 Tallinn, Estonia, for Evermatter Cloud. They
            apply when you receive an invitation or use the Cloud service. The Evermatter software
            remains governed by the licence in its repository. {SHORT_LINES_NOTE}
          </p>
        </div>
      }
    >
      <Section id="eligibility" title="Eligibility and availability" gist={GIST.eligibility}>
        <p>
          You can start Evermatter Cloud with your email address. If admission is paused or Cloud is
          full, we add you to a waitlist. We email you when a place opens. Joining the waitlist does
          not create an account or promise a date.
        </p>
        <p>
          You must be at least 18 years old and legally able to enter this agreement. Provide
          accurate account information, keep access to your email and connected clients secure, and
          promptly tell us about suspected unauthorized use. An account is personal and may not be
          sold or transferred.
        </p>
      </Section>

      <Section id="service" title="The service" gist={GIST.service}>
        <p>
          Evermatter Cloud provides an isolated managed knowledge store through approved MCP
          clients. Client availability and model behavior are partly controlled by third-party
          providers such as Anthropic and OpenAI and remain subject to their terms. We may change
          features, limits, compatible clients, or infrastructure as the service develops. We do not
          promise a service-level agreement, but we will operate the service with reasonable care
          and communicate material changes where practicable.
        </p>
      </Section>

      <Section id="your-data" title="Your data" gist={GIST.yourData}>
        <p>
          You retain ownership of the knowledge content you provide. You grant Substrate Systems OÜ
          a limited, non-exclusive permission to host, copy, process, index, transmit to your
          authorized clients and to a service that you, or an AI client acting for you, ask us to
          send it to, secure, export, and delete that content only as needed to provide and
          protect Evermatter Cloud. You are responsible for having the right to store and process
          the content you submit. The privacy policy explains the plaintext-in-cell boundary and how
          service providers handle data.
        </p>
      </Section>

      <Section id="saved-content" title="Content you ask Cloud to save" gist={GIST.savedContent}>
        <p>
          When you, or an AI client acting for you, ask Evermatter Cloud to save a link, Cloud
          fetches that one public page, document or audio file and stores it in your account only.
          You direct each save: Cloud keeps each saved item private to your account and publishes
          nothing. You are responsible for having the right to keep the content you ask Cloud to
          save. Do not use saving to collect content from sources you know to be unlawful.
        </p>
      </Section>

      <Section
        id="acceptable-use"
        title="Acceptable use and availability"
        gist={GIST.acceptableUse}
      >
        <p>
          Do not use Evermatter Cloud to break the law; infringe privacy, confidentiality, or
          intellectual property rights; distribute malware; harm or deceive others; probe another
          tenant; bypass quotas, access, or security controls; interfere with the service; or use
          automated traffic that creates unreasonable load. We may apply reasonable storage,
          request, and rate limits. We may suspend access immediately where needed to protect users,
          data, infrastructure, or third parties, and will give notice where lawful and practicable.
          Where we suspend access because of the account&apos;s content, the holder receives a
          statement of reasons under Article 17 of the Digital Services Act.
        </p>
      </Section>

      <Section id="notices" title="Notices and removal" gist={GIST.notices}>
        <p>
          A person reviews each notice and decides; we use no automated tools to detect or remove
          content. For reports of offences under Articles 3 to 7 of Directive 2011/93/EU, or of a
          threat to someone&apos;s life or safety, we act at once. We disable access to the item,
          keep it for the authorities, and report it to the authorities of the Member State
          concerned, or to the Estonian Police and Border Guard Board when that state is unclear.
        </p>
        <p>
          For every other substantiated notice that content is illegal or breaches these terms, we
          write to the account holder and ask them to remove the item. If they do not, we decide
          what the law and these terms require, and tell them why in a statement of reasons. The
          account holder can reply or object through the contact address below, or go to court. The{" "}
          <Link href={productHref("/exomem/support")}>support page</Link> explains how to report
          content and how we handle a notice.
        </p>
      </Section>

      <Section
        id="contact-points"
        title="Points of contact under the Digital Services Act"
        gist={GIST.contactPoints}
      >
        <p>
          Under Article 11 of the Digital Services Act, our single point of contact for authorities
          of the EU Member States, the European Commission and the European Board for Digital
          Services is <ContactAddress />. We accept communications in Estonian and English.
        </p>
        <p>
          Under Article 12, users can reach us at the same address. A person, not only an automated
          system, reads and answers messages to this address. We act on orders we receive from the
          competent authorities, and we report information that suggests a threat to someone&apos;s
          life or safety to the competent authorities.
        </p>
      </Section>

      <Section
        id="subscription"
        title="Subscription, export, and deletion"
        gist={GIST.subscription}
      >
        <p>
          Evermatter Cloud is a monthly subscription. Paddle sells it as our reseller and merchant
          of record, and handles payment, tax and invoices under its own{" "}
          <a href="https://www.paddle.com/legal/buyer-terms">buyer terms</a>. A friend&apos;s
          invitation can include a lower price that lasts while you stay subscribed, and some
          invitations cover the subscription. If a payment fails, your Cloud stays available
          read-only while Paddle retries it.
        </p>
        <p>
          You can stop using the service, disconnect clients, export your canonical data, and
          request verified account deletion at any time. Ending access does not erase information
          already sent to a third-party client; manage that information with the client provider.
        </p>
        <p>
          If you cancel an Evermatter Cloud subscription, your data remains available in a read-only
          state for 30 days after cancellation so you can export it. We will name the exact end date
          in the cancellation email. If you resubscribe before that date, access is restored; after
          it, your Cloud cell and its data are deleted.
        </p>
      </Section>

      <Section
        id="intellectual-property"
        title="Intellectual property and feedback"
        gist={GIST.intellectualProperty}
      >
        <p>
          These terms do not transfer ownership of your content or limit the rights that the
          published repository licences grant: Evermatter&apos;s repository licence for the server,
          and AGPL-3.0-or-later for the Substrate control plane. Substrate Systems OÜ retains rights
          in the Cloud service, site, branding, and materials not published under those licences. If
          you send feedback, you allow us to use it without obligation, but it does not give us
          rights to your knowledge content.
        </p>
      </Section>

      <Section id="liability" title="Warranty and liability" gist={GIST.liability}>
        <p>
          The service is provided on an as-available basis. To the extent permitted by law, we
          disclaim implied warranties and are not liable for indirect, incidental, special, or
          consequential loss. Our aggregate liability for the Cloud service is limited to the amount
          you paid for it in the twelve months before the event giving rise to the claim. Nothing in
          these terms excludes liability or consumer rights that applicable law does not allow us to
          exclude or limit.
        </p>
      </Section>

      <Section id="termination" title="Termination, law, and changes" gist={GIST.termination}>
        <p>
          You may terminate by cancelling your subscription or requesting deletion. We may end an
          account for material breach, security risk, legal requirement, or discontinuation of the
          service. When we end an account because of its content, the account holder receives a
          statement of reasons under Article 17 of the Digital Services Act. If we discontinue the
          service we will give reasonable notice, refund any prepaid period not yet used, and keep
          export available through that notice period. Provisions that by their nature survive
          termination—including ownership, retained legal records, warranty, and liability
          terms—continue to apply. Estonian law governs these terms, without depriving consumers of
          mandatory protections available in their country. Disputes are subject to the competent
          Estonian courts unless mandatory consumer law provides otherwise.
        </p>
        <p>
          We will update the revision date and provide appropriate notice before a material change
          takes effect. Questions or legal notices go to <ContactAddress />. See the{" "}
          <Link href={productHref("/exomem/privacy")}>privacy policy</Link> and{" "}
          <Link href={productHref("/exomem/support")}>support page</Link> for the related service
          details.
        </p>
      </Section>
    </ExomemPublicPage>
  );
}
