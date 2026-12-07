import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, describe, it, mock } from "node:test";
import sitemap from "../../sitemap";
import { renderPrivacyBlocks } from "../privacy/__tests__/render";

const source = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

after(() => mock.reset());

describe("Exomem marketplace public surface", () => {
  it("keeps checkout off the public landing page", () => {
    assert.doesNotMatch(source("src/app/exomem/page.tsx"), /billing\/checkout/);
  });

  it("publishes the stable policy routes in the sitemap", () => {
    const entries = sitemap();
    const urls = new Set(entries.map((entry) => entry.url));

    for (const path of ["privacy", "terms", "support"]) {
      assert.ok(urls.has(`https://substratesystems.io/exomem/${path}`));
      assert.match(source(`src/app/exomem/${path}/page.tsx`), /Exomem/);
    }
  });

  it("describes the actual Cloud privacy boundary and support route", async () => {
    // The sentences live in privacy/claims.ts, so this reads the rendered page, not its source.
    const privacy = (await renderPrivacyBlocks(true)).join("\n");
    const support = source("src/app/exomem/support/page.tsx");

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
    // promised, and the backups' EU region is not claimed for them.
    assert.match(boundary, /delete the stored copies with no manual step/i);
    assert.doesNotMatch(boundary, /operator-run/i);
    // The retired keys survive in database backups until those expire, so "unreadable" is conditional.
    assert.match(
      boundary,
      /unreadable without keys that survive only in encrypted database backups until they expire/i
    );
    assert.match(
      boundary,
      /encrypted backups, held in its EU region, and separately for stored originals/i
    );
    assert.doesNotMatch(boundary, /Neon for PostgreSQL|Cloudflare for protected networking/i);
    assert.doesNotMatch(privacy, /Hosted/);
    assert.match(privacy, /founder@substratesystems\.io/);
    assert.match(privacy, /registry code\s*17394552/i);
    assert.match(privacy, /legitimate interests/i);
    assert.match(privacy, /Estonian Data Protection Inspectorate/i);
    assert.doesNotMatch(privacy, /Draft|Owner review required/i);
    assert.match(support, /founder@substratesystems\.io/);
  });

  // The terms carry the DSA additions: content the holder asks Cloud to save, the notice and
  // removal rule, and the Article 11 and Article 12 points of contact.
  it("carries the saved-content terms and the Digital Services Act contacts", () => {
    const terms = source("src/app/exomem/terms/page.tsx").replace(/\s+/g, " ");

    assert.match(terms, /Revised 7 December 2026/);
    assert.match(terms, /Content you ask Cloud to save/i);
    assert.match(terms, /stores it in your account only/i);
    assert.match(terms, /responsible for having the right to keep/i);
    assert.match(terms, /sources you know to be unlawful/i);
    assert.match(terms, /Notices and removal/i);
    assert.match(terms, /substantiated notice/i);
    assert.match(terms, /statement of\s*reasons/i);
    assert.match(terms, /Points of contact under the Digital Services Act/i);
    assert.match(terms, /Article 11/i);
    assert.match(terms, /Article 12/i);
    assert.match(terms, /Estonian and English/i);
    assert.match(terms, /not automated only/i);
    assert.match(terms, /threat to someone/i);
  });

  // The privacy policy discloses the saved-link fetch, names GDPR Article 14(5)(b) for people
  // named in saved content with its Article 6(1)(f) basis, and gives the notice-record retention.
  it("discloses saved links, people named in saved content, and notice retention", async () => {
    const privacySource = source("src/app/exomem/privacy/page.tsx").replace(/\s+/g, " ");
    const privacy = (await renderPrivacyBlocks(true)).join("\n").replace(/\s+/g, " ");

    assert.match(privacySource, /Revised 7 December 2026/);
    assert.match(privacy, /Saved links and fetched pages/i);
    assert.match(privacy, /stores it in your account only/i);
    assert.match(privacy, /robots\.txt/i);
    assert.match(privacy, /User-Agent/i);
    assert.match(privacy, /paywall/i);
    assert.match(privacy, /reserves text and data mining/i);
    assert.match(privacy, /captions/i);
    assert.match(privacy, /never keeps the video or its audio/i);
    assert.match(privacy, /People named in content you save/i);
    assert.match(privacy, /legitimate interest/i);
    assert.match(privacy, /Article 6\(1\)\(f\)/i);
    assert.match(privacy, /erasure/i);
    assert.match(privacy, /Article 14\(5\)\(b\)/i);
    assert.match(privacy, /notice record/i);
    assert.match(privacy, /3 years/i);
  });

  // The support page publishes the Article 16 notice route: its four fields and the steps a
  // notice goes through.
  it("publishes the report route for illegal content and its handling steps", () => {
    const support = source("src/app/exomem/support/page.tsx").replace(/\s+/g, " ");

    assert.match(support, /Report content/i);
    assert.match(support, /hosting service/i);
    assert.match(support, /Article 16/i);
    assert.match(support, /Digital Services Act/i);
    assert.match(support, /why you believe the content is illegal/i);
    assert.match(support, /exact location \(URL\)/i);
    assert.match(support, /account that holds it/i);
    assert.match(support, /name and email address/i);
    assert.match(support, /child sexual abuse material/i);
    assert.match(support, /good faith/i);
    assert.match(support, /accurate and complete/i);
    assert.match(support, /confirm receipt/i);
    assert.match(support, /cannot locate it/i);
    assert.match(support, /statement of\s*reasons/i);
    assert.match(support, /tell the sender our decision/i);
  });
});
