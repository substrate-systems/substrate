import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, describe, it, mock } from "node:test";
import sitemap from "../../sitemap";
import { renderPrivacyBlocks } from "../(site)/privacy/__tests__/render";

const source = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

after(() => mock.reset());

describe("Exomem marketplace public surface", () => {
  it("keeps checkout off the public landing page", () => {
    assert.doesNotMatch(source("src/app/exomem/(site)/page.tsx"), /billing\/checkout/);
  });

  it("publishes the stable policy routes in the sitemap", () => {
    const entries = sitemap();
    const urls = new Set(entries.map((entry) => entry.url));

    for (const path of ["privacy", "terms", "support"]) {
      assert.ok(urls.has(`https://substratesystems.io/exomem/${path}`));
      assert.match(source(`src/app/exomem/(site)/${path}/page.tsx`), /Exomem/);
    }
  });

  it("describes the actual Cloud privacy boundary and support route", async () => {
    // The sentences live in privacy/claims.ts, so this reads the rendered page, not its source.
    const privacy = (await renderPrivacyBlocks(true)).join("\n");
    const support = source("src/app/exomem/(site)/support/page.tsx");

    // The privacy requirement of the Exomem change
    // harden-exomem-cloud-operator-access: claim only isolation, a key-blind
    // edge, no accidental operator access with deliberate access audited, and
    // encryption at rest and in backups; disclose that the edge and gateway
    // see traffic and that the operator holds the keys; never claim the
    // operator cannot access tenant data.
    const boundary = privacy.replace(/\s+/g, " ");
    assert.match(boundary, /own isolated cell\. Other accounts cannot reach your data/i);
    assert.match(boundary, /knowledge store and its backups are encrypted at rest/i);
    assert.match(boundary, /encrypted in transit/i);
    assert.match(boundary, /edge that receives connections cannot read the keys/i);
    assert.match(boundary, /processes it in plaintext/i);
    assert.match(boundary, /edge and gateway see requests and responses/i);
    assert.match(
      boundary,
      /hold the encryption keys .* so we could deliberately read your content/i
    );
    assert.match(boundary, /nobody sees your content by accident/i);
    assert.match(boundary, /audit log/i);
    // Day-to-day operator access is still an administrator login to the server. A claim waits for
    // its mechanism (Exomem make-cloud-cells-operator-resistant, design D7), so the copy discloses
    // that login and does not claim a routine access that cannot reach content.
    assert.match(boundary, /administrator login .* could reach your data and its keys/i);
    assert.doesNotMatch(boundary, /cannot open a session inside your cell/i);
    assert.doesNotMatch(
      boundary,
      /\b(we|operators?|staff) (cannot|can't|are unable to|have no way to) (access|read|see)\b/i
    );
    assert.doesNotMatch(
      boundary,
      /zero-knowledge (service|product|encryption)|end-to-end encrypted service/i
    );
    // The privacy requirement of add-cloud-media-store (cloud-operator-access): the media store's
    // standard-mode custody is disclosed, with no tenant-held or operator-unreadable claim.
    assert.match(boundary, /encrypts each original before it leaves the cell/i);
    assert.match(boundary, /wrapped under the same per-cell root key/i);
    assert.match(boundary, /We can unwrap that root key, so we could deliberately decrypt/i);
    assert.match(boundary, /make no claim that only you can read them/i);
    assert.match(boundary, /an export is a plain ZIP/i);
    assert.doesNotMatch(boundary, /(unreadable|inaccessible) to (us|operators?)/i);
    // Stored originals are deleted by the system (cloud-cell-storage-deletion), so no manual step is
    // promised, and they are not described as backups.
    assert.match(boundary, /delete the stored copies with no manual step/i);
    assert.doesNotMatch(boundary, /operator-run/i);
    // The retired keys survive in database backups until those expire, so "unreadable" is conditional.
    assert.match(
      boundary,
      /unreadable without keys that survive only in encrypted database backups until they expire/i
    );
    // Each kind of file at Backblaze is named with its place and its encryption: the places are
    // deployment values, so one sentence for all of them can be true for some and false for others.
    assert.match(
      boundary,
      /backups of your cell in the United States, or in its EU region if your cell was made before/i
    );
    assert.match(boundary, /An export is encrypted only by Backblaze/i);
    assert.match(
      boundary,
      /backups of the account database are held in Backblaze(&apos;|')s EU region/i
    );
    assert.doesNotMatch(boundary, /Neon for PostgreSQL|Cloudflare for protected networking/i);
    assert.doesNotMatch(privacy, /Hosted/);
    assert.match(privacy, /founder@substratesystems\.io/);
    assert.match(privacy, /registry code\s*17394552/i);
    assert.match(privacy, /legitimate interests/i);
    assert.match(privacy, /Estonian Data Protection Inspectorate/i);
    assert.doesNotMatch(privacy, /Draft|Owner review required/i);
    assert.match(support, /email <ContactAddress \/> with/);
  });

  // The terms carry the DSA points of contact: the Article 11 contact with its accepted
  // languages, and the human Article 12 contact.
  it("carries the Digital Services Act points of contact", () => {
    const terms = source("src/app/exomem/(site)/terms/page.tsx").replace(/\s+/g, " ");

    assert.match(terms, /Article 11[\s\S]*Estonian and English/);
    assert.match(terms, /not only an automated system/);
  });

  // The privacy policy keeps the GDPR Article 14(5)(b) section for people named in saved content
  // and the notice-record retention period.
  it("keeps the Article 14(5)(b) section and the notice-record period", () => {
    const privacy = source("src/app/exomem/(site)/privacy/page.tsx").replace(/\s+/g, " ");

    assert.match(privacy, /Article 14\(5\)\(b\)/i);
    assert.match(privacy, /notice record.*for 3 years/);
  });

  it("names Soundiiz where content can go, with what it gets and when", async () => {
    const blocks = await renderPrivacyBlocks(true);

    assert.ok(blocks.some((text) => /other people.*Soundiiz when the account holder has turned it on and they, or an AI client acting for them, ask to send it/.test(text)));
    const recipient = blocks.find((text) => text.startsWith("Soundiiz is"));
    assert.ok(recipient);
    assert.match(recipient, /BRICKOFT/);
    assert.match(recipient, /nothing until you turn this on in Home\. It is off at first/);
    assert.match(recipient, /you can turn it off there at any time/);
    assert.match(recipient, /While it is on, .* when you, or an AI client acting for you, ask to send it/);
    assert.match(recipient, /title.*description.*music service.*tracks: their titles, artists, albums and recording codes/);
    assert.match(recipient, /its own terms and privacy policy/);

    const terms = source("src/app/exomem/(site)/terms/page.tsx").replace(/\s+/g, " ");
    assert.match(terms, /to a service that you turned on or connected in Home/);
    assert.ok(
      blocks.some((text) => /whether you turned on sending playlists to Soundiiz, and when/.test(text))
    );
  });

  it("names ListenBrainz with what it gets, from whom, when it starts and what ends it", async () => {
    const blocks = await renderPrivacyBlocks(true);

    const recipient = blocks.find((text) => text.startsWith("ListenBrainz is"));
    assert.ok(recipient);
    assert.match(recipient, /MetaBrainz Foundation/);
    assert.match(recipient, /nothing about you until you connect it in Home/);
    assert.match(
      recipient,
      /Our servers then send it the token that you enter, to check whose account/
    );
    assert.match(recipient, /After that they send only the name of that account/);
    assert.match(recipient, /when you connect, every few hours on a schedule/);
    assert.match(recipient, /when you, or an AI client acting for you, ask for a refresh/);
    assert.match(recipient, /stops within five minutes when you disconnect/);
    assert.match(recipient, /runs out after one year/);
    assert.match(recipient, /new token at ListenBrainz does not stop it/);
    assert.ok(blocks.some((text) => /We do not keep the ListenBrainz token/.test(text)));
  });

  // The support page publishes the Article 16 notice route: its four fields, the statement of
  // reasons and the urgent police path.
  it("publishes the notice route, its fields and the police path", () => {
    const support = source("src/app/exomem/(site)/support/page.tsx").replace(/\s+/g, " ");

    assert.match(support, /Article 16/);
    assert.match(support, /why you believe the content is illegal/i);
    assert.match(support, /exact location \(URL\)/i);
    assert.match(support, /name and email address/i);
    assert.match(support, /good faith/i);
    assert.match(support, /statement of\s*reasons/i);
    assert.match(support, /Estonian Police and Border Guard Board/);
  });
});
