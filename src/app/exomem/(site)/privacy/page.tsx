import { productHref } from "@/lib/exomem/product-href";
import Link from "next/link";
import { loadExportTtlHours } from "@/lib/exomem-hosted/cloud-config";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { ExomemPublicPage } from "../public-page";
import { ContactAddress } from "../../reading/ContactAddress";
import { Section } from "../../reading/Section";
import { SHORT_LINES_NOTE } from "../../reading/short-lines";
import { slotText, type ClaimFacts, type ClaimSlot } from "./claims";
import { gist, privacySummary, PROVIDERS } from "./summary";

/** Set at the release that changes what this page says. */
const REVISED = "2 January 2027";

export const metadata = buildExomemMetadata({
  title: "Evermatter Cloud Privacy Policy",
  description:
    "How Substrate Systems OÜ collects, processes, and protects data in Evermatter Cloud, covering your knowledge store, account records, OAuth session metadata, and your rights as a data subject.",
  path: "/exomem/privacy",
});

// A paragraph of privacy claims. Each claim shows only while its mechanism is in force (claims.ts).
function Claims({ slot, facts, lead }: { slot: ClaimSlot; facts: ClaimFacts; lead?: string }) {
  const text = slotText(slot, facts, lead);
  return text === null ? null : <p>{text}</p>;
}

export default function ExomemPrivacyPage() {
  const exportTtlHours = loadExportTtlHours();
  const facts = { exportTtlHours };
  const loggingText = slotText("operations-logging", facts);
  // Home offers the export only while the export flag is on (design.md deviation (s)). This
  // page is static, so it reads the flag at build, and a flag change takes a deploy.
  const exportOffered = cloudExportsEnabled();
  return (
    <ExomemPublicPage
      title="Privacy"
      note={`Revised ${REVISED}`}
      drawing={{ summary: privacySummary(exportOffered) }}
      start={
        <div data-prose>
          <p>
            This policy covers the Evermatter Cloud service and its public product, account, OAuth,
            and support pages. The data controller is Substrate Systems OÜ (Estonian registry code
            17394552), Siidisaba tn 13/2-14, 11311 Tallinn, Estonia. Privacy questions and rights
            requests can be sent to <ContactAddress />. {SHORT_LINES_NOTE}
          </p>
        </div>
      }
    >
      <Section id="data" title="Data we process" gist={gist("data")}>
        <ul>
          <li>
            <strong>Account and authorization data:</strong> email address, invitation and consent
            state, client registration metadata, session and OAuth token digests, and account
            status. Ordinary Cloud sign-in is passwordless. Directory reviewers use dedicated
            credentials for a separate sample account; the authentication database stores a password
            hash, not the raw password.
          </li>
          <li>
            <strong>Browsers that sign in:</strong> when somebody signs in to your account from a
            browser that we don&apos;t recognise, we email you: the time, the kind of browser, and
            what to do if it wasn&apos;t you. To notice a new browser, we keep a random code in a
            cookie on it, which stays after you sign out. With your account we keep a scrambled copy
            of that code and the time of the last sign-in there. We keep both for up to 400 days
            after that sign-in. Our copy goes earlier if you delete your account. Our legal basis is
            our legitimate interest in keeping your account safe (GDPR Article 6(1)(f)).
          </li>
          <li>
            <strong>Your knowledge store:</strong> Markdown, media, links, metadata, searches, and
            changes you send through an authorized Evermatter client. Search indexes and caches are
            derived from this content. Stored originals, such as recordings, videos, and large
            files, may sit in a separate encrypted object store instead of on your cell&apos;s disk
            (see the security boundary below).
          </li>
          <li>
            <strong>Saved links and fetched pages:</strong> when you, or an AI client acting for
            you, ask Cloud to save a link, Cloud fetches that one public page, document or audio
            file and stores it in your account only. The fetch respects the site&apos;s robots.txt,
            names itself in its User-Agent, sends no login or cookies, and never gets past a paywall
            or a bot check. Where a site reserves text and data mining, Cloud keeps only the link.
            For a YouTube video, Cloud may keep the video&apos;s existing captions, obtained through
            a transcript provider; it never keeps the video or its audio.
          </li>
          <li>
            <strong>Listening history:</strong> when you connect ListenBrainz in Home, the name of
            that ListenBrainz account, the dates of the connection, an earlier account name that you
            confirm, and the plays that Cloud then saves in your account. We do not keep the
            ListenBrainz token that you enter.
          </li>
          <li>
            <strong>Sending playlists:</strong> whether you turned on sending playlists to Soundiiz,
            and when.
          </li>
          <li>
            <strong>Operations and security data:</strong> timestamps, coarse counts and sizes, a
            per-tenant quiet hour derived from those counts to schedule maintenance, client/protocol
            version, opaque request and resource identifiers, rate-limit records, service health,
            and security events.
            {loggingText === null ? null : ` ${loggingText}`}
          </li>
          <li>
            <strong>Billing data:</strong> Paddle customer, transaction, subscription, product, and
            status identifiers. Paddle handles payment-card details; Evermatter does not receive
            them.
          </li>
          <li>
            <strong>Support data:</strong> messages and content-free diagnostics you choose to send
            us. Please do not send knowledge content, tokens, invite links, or screenshots
            containing them.
          </li>
        </ul>
      </Section>

      <Section
        id="people-named"
        title="People named in content you save"
        gist={gist("peopleNamed")}
      >
        <p>
          Pages and documents that a person saves can contain information about other people. We
          store that information only in the saving person&apos;s private account and do not publish
          it. It reaches only the service providers listed on this page, the clients the account
          holder connects, and Soundiiz when the account holder has turned it on and they, or an AI
          client acting for them, ask to send it a playlist, as described below. We keep it while
          the account holder keeps the saved item, including in their Trash; after the account is
          deleted, copies expire on the schedule under &ldquo;Retention, export, and deletion&rdquo;
          below. Our lawful basis is legitimate interest (GDPR Article 6(1)(f)): the account
          holder&apos;s interest in keeping a private copy of what they read. A person named in
          saved content can ask for its erasure through the contact address above. They can also
          object to this processing under GDPR Article 21 through the same address. This section is
          the information we provide under GDPR Article 14(5)(b).
        </p>
      </Section>

      <Section id="purposes" title="Purposes and legal bases" gist={gist("purposes")}>
        <p>
          We process account and knowledge-store data to provide the service you request and perform
          our agreement with you. We process limited security, reliability, support, and abuse data
          for our legitimate interests in operating and protecting Evermatter and its users. We
          process billing and business records where necessary for our agreement and legal
          obligations. If we ask for optional consent, you can withdraw it without affecting earlier
          lawful processing.
        </p>
        <p>We do not use your content to train AI models.</p>
      </Section>

      <Section id="security-boundary" title="The security boundary" gist={gist("boundary")}>
        <Claims slot="boundary-storage-and-transport" facts={facts} />
        <Claims slot="boundary-plaintext-and-keys" facts={facts} />
        <Claims slot="boundary-stored-originals" facts={facts} />
        <Claims slot="boundary-operator-access" facts={facts} />
        <Claims slot="boundary-tenant-lock" facts={facts} />
      </Section>

      <Section id="providers" title="AI clients and service providers" gist={gist("providers")}>
        <table>
          <tbody>
            {PROVIDERS.map(({ name, does, where }) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td>{does}</td>
                <td>{where}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          When you connect Claude, ChatGPT, Codex, or another MCP client, that client sends
          authorized tool requests to Evermatter and receives the requested results. The client
          provider processes those prompts and results under its own terms and privacy policy;
          disconnecting the client revokes its future Evermatter access but does not delete data
          already handled by that provider.
        </p>
        <p>
          Soundiiz is a French service, run by BRICKOFT, that copies playlists to music services.
          Evermatter sends it nothing until you turn this on in Home. It is off at first, and you
          can turn it off there at any time. While it is on, a playlist goes to Soundiiz when you,
          or an AI client acting for you, ask to send it. Soundiiz then receives the title of that
          playlist, its description and the music service it should go to if they are given, and its
          tracks: their titles, artists, albums and recording codes (ISRC). We add nothing that
          names you or your account. From then on, Soundiiz handles the playlist under its own{" "}
          <a href="https://soundiiz.com/terms">terms and privacy policy</a>.
        </p>
        <p>
          ListenBrainz is a public listening history, run by the MetaBrainz Foundation. Evermatter
          sends it nothing about you until you connect it in Home. Our servers then send it the
          token that you enter, to check whose account it is. After that they send only the name of
          that account, with how many plays to list and from what time, to read its public plays:
          when you connect, every few hours on a schedule, and when you, or an AI client acting for
          you, ask for a refresh. We add nothing that names your Evermatter account. This stops
          within five minutes when you disconnect ListenBrainz in Home, when the connection runs out
          after one year, or when your account is deleted. A new token at ListenBrainz does not stop
          it. We keep the account name and the dates until your Evermatter account is deleted.
          ListenBrainz handles what it receives under MetaBrainz&apos;s own{" "}
          <a href="https://metabrainz.org/privacy">privacy policy</a>.
        </p>
        <p>
          We use service providers only as needed to operate Evermatter: Vercel for the public web,
          sign-in and account service, including the content that Home shows you when you browse or
          ask your memory there; Hetzner for the servers in Germany that run your cell, hold its
          encrypted storage, and host the account database; Backblaze for backups, imports, exports
          and stored originals, as described below; Cloudflare for DNS and Turnstile bot protection;
          Brevo for transactional email; and Paddle as merchant of record. Until 10 October 2026,
          Neon also held a frozen copy of the account database from before it moved to our own
          servers; that copy is now deleted. The public site may use privacy-filtered Vercel/PostHog
          analytics; Evermatter account identifiers, email, knowledge content, tokens, and private
          routes are filtered from those events. Providers may process data outside the EEA under
          the safeguards required by applicable data-protection law.
        </p>
        <p>
          Backblaze holds the backups of your cell in the United States, or in its EU region if your
          cell was made before 11 November 2026. They are encrypted on our servers before they are
          sent, with a password that Backblaze does not have. Files that you import or export
          through Home are held in the United States for a short time. An import is encrypted in
          your browser before it is uploaded. An export is encrypted only by Backblaze, on its own
          disks. It is deleted after {exportTtlHours} hours, or earlier when a newer export replaces
          it. The backups of the account database are held in Backblaze&apos;s EU region. Stored
          originals, where your cell uses the media store, are held at Backblaze too. Both are
          encrypted before they are sent. Backblaze is certified under the EU-U.S. Data Privacy
          Framework, and its data processing agreement contains the EU standard contractual clauses.
        </p>
        <p>
          Until 26 December 2026 this page said that all encrypted backups were held in the EU. That
          was wrong for cells made since 11 November 2026.
        </p>
        <p>
          Turnstile checks technical signals such as your IP address, browser information and
          connection characteristics to protect the start form from automated abuse. Our server
          sends Cloudflare the challenge token and your IP address to verify the check. Cloudflare
          acts as our processor for that protection and as an independent controller when it uses
          these signals to improve Turnstile. We do not send your knowledge content to Turnstile.
          See{" "}
          <a href="https://www.cloudflare.com/turnstile-privacy-policy/">
            Cloudflare&apos;s Turnstile privacy policy
          </a>{" "}
          for its data practices.
        </p>
      </Section>

      <Section id="retention" title="Retention, export, and deletion" gist={gist("retention")}>
        {exportOffered ? (
          <Claims
            slot="export"
            facts={facts}
            lead="Your canonical knowledge content remains yours and is kept while your Cloud account is active."
          />
        ) : (
          <p>
            Your canonical knowledge content remains yours and is kept while your Cloud account is
            active. For an export, use the address on the{" "}
            <Link href={productHref("/exomem/support")}>support page</Link>, which takes privacy,
            export, and deletion requests.
          </p>
        )}
        <Claims slot="deletion" facts={facts} />
        <p>
          An item you delete moves to your cell&apos;s Trash, where you can restore it. Nothing
          empties the Trash on a schedule: it stays until your account is deleted.
        </p>
        <p>
          When you ask to start Evermatter, we keep your email address with your place on the
          waitlist or with your start link. If you do not open an account, we delete it 180 days
          after your last request or after your last start link expires, whichever is later. We keep
          the address and content of each email we send you for 30 days after we send it or stop
          trying, and then we remove them.
        </p>
        <p>
          When we handle a notice of illegal content, we keep the notice record—who reported what,
          the decision, and its dates—for 3 years, and then delete it. Our bases are our legal
          obligation under the Digital Services Act (GDPR Article 6(1)(c)) and our legitimate
          interest in defending claims (Article 6(1)(f)).
        </p>
      </Section>

      <Section id="monthly-update-email" title="Monthly update email" gist={gist("monthlyEmail")}>
        <p>
          Once a month we may email the owner of an account about the changes in Evermatter that
          they are most likely to notice. It uses your email address, your email display settings
          and which release your cell runs, so that it lists only changes your cell already has. A
          new account gets it unless the owner opts out at signup. An account opened before this
          email existed gets it only if the owner, or the operator at the owner&apos;s request,
          turns it on. You can turn it off on Home, under &quot;Monthly update email&quot;, or with
          the one-click unsubscribe link in each email. Reviewer accounts never get it.
        </p>
      </Section>

      <Section id="rights" title="Your choices and rights" gist={gist("rights")}>
        <p>
          Depending on applicable law, you can ask to access, correct, delete, restrict, or receive
          a portable copy of your personal data, and object to processing based on legitimate
          interests. You can withdraw consent where processing relies on it. We do not use
          Evermatter data for solely automated decisions with legal or similarly significant
          effects. You may also complain to the Estonian Data Protection Inspectorate or your local
          supervisory authority.
        </p>
      </Section>

      <Section id="changes" title="Changes and contact" gist={gist("changes")}>
        <p>
          We will update the revision date when this policy changes and give appropriate notice of a
          material change. Contact <ContactAddress /> or see the{" "}
          <Link href={productHref("/exomem/support")}>support page</Link> for help with privacy,
          export, or deletion.
        </p>
      </Section>
    </ExomemPublicPage>
  );
}
