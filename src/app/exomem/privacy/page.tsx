import Link from "next/link";
import { loadExportTtlHours } from "@/lib/exomem-hosted/cloud-config";
import { cloudExportsEnabled } from "@/lib/exomem-hosted/cloud-exports";
import { buildExomemMetadata } from "@/lib/exomem/metadata";
import { ExomemPublicPage } from "../public-page";

export const metadata = buildExomemMetadata({
  title: "Evermatter Cloud Privacy Policy",
  description:
    "How Substrate Systems OÜ collects, processes, and protects data in Evermatter Cloud, covering your knowledge store, account records, OAuth session metadata, and your rights as a data subject.",
  path: "/exomem/privacy",
});

export default function ExomemPrivacyPage() {
  const exportTtlHours = loadExportTtlHours();
  // Home offers the export only while the export flag is on (design.md deviation (s)). This
  // page is static, so it reads the flag at build, and a flag change takes a deploy.
  const exportOffered = cloudExportsEnabled();
  return (
    <ExomemPublicPage title="Evermatter Cloud privacy" eyebrow="Revised 2 December 2026">
      <p>
        This policy covers the Evermatter Cloud service (formerly Exomem Cloud) and its public
        product, account, OAuth, and support pages. The data controller is Substrate Systems OÜ
        (Estonian registry code 17394552), Siidisaba tn 13/2-14, 11311 Tallinn, Estonia. Privacy
        questions and rights requests can be sent to{" "}
        <a href="mailto:founder@substratesystems.io">founder@substratesystems.io</a>.
      </p>

      <h2>Data we process</h2>
      <ul>
        <li>
          <strong>Account and authorization data:</strong> email address, invitation and consent
          state, client registration metadata, session and OAuth token digests, and account status.
          Ordinary Cloud sign-in is passwordless. Directory reviewers use dedicated credentials for
          a separate sample account; the authentication database stores a password hash, not the raw
          password.
        </li>
        <li>
          <strong>Your knowledge store:</strong> Markdown, media, links, metadata, searches, and
          changes you send through an authorized Evermatter client. Search indexes and caches are
          derived from this content. Stored originals, such as recordings, videos, and large files,
          may sit in a separate encrypted object store instead of on your cell&apos;s disk (see
          the security boundary below).
        </li>
        <li>
          <strong>Operations and security data:</strong> timestamps, coarse counts and sizes,
          a per-tenant quiet hour derived from those counts to schedule maintenance,
          client/protocol version, opaque request and resource identifiers, rate-limit records,
          service health, and security events. Operational logging is designed to exclude note
          content, queries, filenames, email addresses, tokens, and private endpoints.
        </li>
        <li>
          <strong>Billing data:</strong> Paddle customer, transaction, subscription, product, and
          status identifiers. Paddle handles payment-card details; Evermatter does not receive them.
        </li>
        <li>
          <strong>Support data:</strong> messages and content-free diagnostics you choose to send
          us. Please do not send knowledge content, tokens, invite links, or screenshots containing
          them.
        </li>
      </ul>

      <h2>Purposes and legal bases</h2>
      <p>
        We process account and knowledge-store data to provide the service you request and perform
        our agreement with you. We process limited security, reliability, support, and abuse data
        for our legitimate interests in operating and protecting Evermatter and its users. We
        process billing and business records where necessary for our agreement and legal
        obligations. If we ask for optional consent, you can withdraw it without affecting earlier
        lawful processing.
      </p>

      <h2>The security boundary</h2>
      <p>
        Each Evermatter Cloud account runs in its own isolated cell. Other accounts cannot reach
        your data. Your knowledge store and its backups are encrypted at rest. Connections from your
        client to the service are encrypted in transit. Inside our private server network, traffic
        from our edge to our gateway and from the gateway to your cell is not yet encrypted; it
        does not cross the public internet. The internet-facing edge that receives connections cannot read the keys that
        protect your stored data.
      </p>
      <p>
        Evermatter Cloud is not zero-knowledge or end-to-end encrypted. To search and serve your
        knowledge, your cell processes it in plaintext, and our edge and gateway see requests and
        responses as they pass through. We hold the encryption keys for your cell&apos;s storage and
        backups, on the server that runs it and in encrypted recovery copies whose key we keep off
        our servers, so we could deliberately read your content. We do not
        claim otherwise.
      </p>
      <p>
        Your cell may keep stored originals, such as recordings, videos, and large files, in a
        separate object store at Backblaze instead of on the cell&apos;s disk. Your cell encrypts
        each original before it leaves the cell. Backblaze, and the internal service that carries
        these files between your cell and the store, see the encrypted bytes, their sizes, and
        object names made with a secret key, not your content or your file names. The key that
        decrypts the originals is wrapped under the same per-cell root key that protects your
        cell&apos;s storage and backups. We can unwrap that root key, so we could deliberately
        decrypt your stored originals. This is not zero-knowledge, and we make no claim that only
        you can read them. When you play, download, or export an original, your cell decrypts it.
        It then reaches you through our edge and gateway like any other response, and an export is
        a plain ZIP.
      </p>
      <p>
        What we have built is that nobody sees your content by accident. Day to day, our operators
        use an administrator login to the server that runs your cell, and that login could reach
        your data and its keys. Reaching your content is still a deliberate act, through that login
        or with an emergency credential that our procedure issues for at most an hour. The cluster
        does not yet enforce that one-hour limit. Our
        account service, which issues the access tokens your clients use, could also issue one for
        your account; that route is not recorded in the cluster audit log. Actions taken through the cluster, including issuing and using the emergency credential, are
        recorded in an audit log on the server. What an administrator login does on the server
        outside the cluster is not recorded there. That log sits on a server we control, so it is a
        record of what happened, not tamper-proof evidence. We use such access only where necessary
        to operate, support, or secure the service, or where the law requires it. Our services are
        designed to keep your content out of their logs. Automated tests check your cell&apos;s logs.
        After each change to the gateway or the cell controller, we also search their logs by hand.
      </p>

      <h2>AI clients and service providers</h2>
      <p>
        When you connect Claude, ChatGPT, Codex, or another MCP client, that client sends authorized
        tool requests to Evermatter and receives the requested results. The client provider
        processes those prompts and results under its own terms and privacy policy; disconnecting
        the client revokes its future Evermatter access but does not delete data already handled by
        that provider.
      </p>
      <p>
        We use service providers only as needed to operate Evermatter: Vercel for the public web,
        sign-in and account service, including the content that Home shows you when you browse or
        ask your memory there; Hetzner for the servers in Germany that run your cell, hold its
        encrypted storage, and host the account database; Backblaze for encrypted backups, held in
        its EU region, and separately for stored originals where your cell uses the media store and
        for imports and exports until they expire; Cloudflare for DNS and Turnstile bot
        protection; Brevo for transactional email; and Paddle as merchant of record. Until 10
        October 2026, Neon also held a frozen copy of the account database from before it moved to
        our own servers; that copy is now deleted. The public site may use privacy-filtered
        Vercel/PostHog analytics; Evermatter account identifiers, email, knowledge content, tokens,
        and private routes are filtered from those events. Providers may process data outside the
        EEA under the safeguards required by applicable data-protection law.
      </p>
      <p>
        Turnstile checks technical signals such as your IP address, browser information and
        connection characteristics to protect the start form from automated abuse. Our server sends
        Cloudflare the challenge token and your IP address to verify the check. Cloudflare acts as
        our processor for that protection and as an independent controller when it uses these
        signals to improve Turnstile. We do not send your knowledge content to Turnstile. See{" "}
        <a href="https://www.cloudflare.com/turnstile-privacy-policy/">
          Cloudflare&apos;s Turnstile privacy policy
        </a>{" "}
        for its data practices.
      </p>

      <h2>Retention, export, and deletion</h2>
      {exportOffered ? (
        <p>
          Your canonical knowledge content remains yours and is kept while your Cloud account is
          active. You can start an export from Home. An export is a plain ZIP of your Markdown notes
          and files, not encrypted to a key of your own. We keep it in our object storage, which the
          storage provider encrypts at rest, for up to {exportTtlHours} hours, and then we delete
          it. You can download it only from Home, through a link that works for 5 minutes.
        </p>
      ) : (
        <p>
          Your canonical knowledge content remains yours and is kept while your Cloud account is
          active. For an export, use the address on the{" "}
          <Link href="/exomem/support">support page</Link>, which takes privacy, export, and
          deletion requests.
        </p>
      )}
      <p>
        You can start verified account deletion from the product. Access credentials expire on their
        stated schedule. On deletion we revoke sessions and client access, close routing, and
        destroy the tenant&apos;s compute and storage and the live copies of its keys through the
        verified deletion workflow
        rather than merely hiding the account. Encrypted copies in our backups and cluster snapshots
        are not erased at that moment. Where our backup custodian manages an account&apos;s backups,
        they expire automatically, normally within about 40 days. Otherwise we delete the backup
        copies by hand after the deletion completes. Stored originals in the object store are
        handled apart: deletion retires the content keys for them first, so what remains is
        unreadable without keys that survive only in encrypted database backups until they
        expire. Our systems then delete the stored copies with no manual step. They hide them
        when the 7-day deletion grace ends, and the object store deletes the hidden copies 14 days
        later, so about 21 days after the deletion they are gone. Until then they remain in the
        store, encrypted. Backups
        of the account database, which hold your cell&apos;s keys in encrypted form, expire on their
        own retention schedule. Minimal billing, security, deletion-proof, and legal
        records may be retained for the period required to resolve disputes, prevent abuse,
        demonstrate deletion, or meet accounting and legal duties; they do not contain the deleted
        knowledge store.
      </p>
      <p>
        When you ask to start Evermatter, we keep your email address with your place on the waitlist
        or with your start link. If you do not open an account, we delete it 180 days after your
        last request or after your last start link expires, whichever is later. We keep the address
        and content of each email we send you for 30 days after we send it or stop trying, and then
        we remove them.
      </p>

      <h2 id="monthly-update-email">Monthly update email</h2>
      <p>
        Once a month we may email the owner of an account about the changes in Evermatter that they
        are most likely to notice. It uses your email address, your email display settings and which
        release your cell runs, so that it lists only changes your cell already has. A new account
        gets it unless the owner opts out at signup. An account opened before this email existed
        gets it only if the owner, or the operator at the owner&apos;s request, turns it on. You can
        turn it off on Home, under &quot;Monthly update email&quot;, or with the one-click
        unsubscribe link in each email. Reviewer accounts never get it.
      </p>

      <h2>Your choices and rights</h2>
      <p>
        Depending on applicable law, you can ask to access, correct, delete, restrict, or receive a
        portable copy of your personal data, and object to processing based on legitimate interests.
        You can withdraw consent where processing relies on it. We do not use Evermatter data for
        solely automated decisions with legal or similarly significant effects. You may also
        complain to the Estonian Data Protection Inspectorate or your local supervisory authority.
      </p>

      <h2>Changes and contact</h2>
      <p>
        We will update the revision date when this policy changes and give appropriate notice of a
        material change. Contact{" "}
        <a href="mailto:founder@substratesystems.io">founder@substratesystems.io</a> or see the{" "}
        <Link href="/exomem/support">support page</Link> for help with privacy, export, or deletion.
      </p>
    </ExomemPublicPage>
  );
}
