import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import { MECHANISMS, PRIVACY_CLAIMS, claimText, isMechanismInForce } from "../claims";
import { renderPrivacyBlocks } from "./render";

const facts = { exportTtlHours: 24 };

// Tripwires on our own authored copy for the two statements that cloud-operator-access forbids.
// They catch the phrasings we would plausibly write; the copy review catches a paraphrase.
const operatorCannotAccess =
  /\b(?:we|operators?|staff|team)\b[^.;]{0,40}\b(?:cannot|can't|can not|unable to|not able to|no way to)\b[^.;]{0,30}\b(?:access|read|see|view|decrypt|reach)\b/i;
const completeRecord =
  /\bcomplete (?:record|log|audit)\b|\b(?:records?|logs?) (?:holds?|lists?|shows?|captures?|covers?|contains?) (?:every|all) (?:access|action|event)/i;

// The disclosures that cloud-operator-access requires, each with the mode it describes.
const requiredDisclosures = [
  ["edge-and-gateway-see-traffic", "every"],
  ["operator-holds-cell-keys", "standard"],
  ["root-can-forge-events", "every"],
  ["provider-console-regains-control", "every"],
  ["unlocked-cell-node-attack", "tenant-locked"],
  ["lost-recovery-code-loses-vault", "tenant-locked"],
  ["merge-rights-reach-release", "every"],
  ["deleted-cell-key-residue", "every"],
  ["export-archive-readable", "every"],
] as const;

after(() => mock.reset());

describe("Cloud privacy claims follow the mechanisms in force", () => {
  it("shows every claim whose mechanism is in force", async () => {
    const page = (await renderPrivacyBlocks(true)).join("\n");
    for (const claim of PRIVACY_CLAIMS.filter((c) => isMechanismInForce(c.mechanism))) {
      assert.ok(page.includes(claimText(claim, facts)), `${claim.id} is missing from the page`);
    }
  });

  it("withholds every claim whose mechanism is not in force", async () => {
    for (const exportsEnabled of [true, false]) {
      const page = (await renderPrivacyBlocks(exportsEnabled)).join("\n");
      for (const claim of PRIVACY_CLAIMS.filter((c) => !isMechanismInForce(c.mechanism))) {
        assert.ok(
          !page.includes(claimText(claim, facts)),
          `${claim.id} shows before it is in force`
        );
      }
    }
  });

  it("shows the export claims only while Home offers the export", async () => {
    const exportClaim = PRIVACY_CLAIMS.find((claim) => claim.id === "export-from-home");
    assert.ok(exportClaim);
    const offered = (await renderPrivacyBlocks(true)).join("\n");
    const withheld = (await renderPrivacyBlocks(false)).join("\n");
    assert.ok(offered.includes(claimText(exportClaim, facts)));
    assert.ok(!withheld.includes(claimText(exportClaim, facts)));
  });

  it("never says that the operator cannot access tenant data", async () => {
    const blocks = [
      ...(await renderPrivacyBlocks(true)),
      ...PRIVACY_CLAIMS.map((claim) => claimText(claim, facts)),
    ];
    for (const block of blocks) assert.doesNotMatch(block, operatorCannotAccess);
  });

  it("never promises a complete record of access", async () => {
    const blocks = [
      ...(await renderPrivacyBlocks(true)),
      ...PRIVACY_CLAIMS.map((claim) => claimText(claim, facts)),
    ];
    for (const block of blocks) assert.doesNotMatch(block, completeRecord);
  });

  it("holds each disclosure that the spec requires, with its mode", () => {
    for (const [id, mode] of requiredDisclosures) {
      const claim = PRIVACY_CLAIMS.find((candidate) => candidate.id === id);
      assert.ok(claim, `${id} is missing`);
      assert.equal(claim.kind, "disclosure", id);
      assert.equal(claim.mode, mode, id);
    }
  });

  it("keeps claim ids unique and marks mechanisms in force only after the ones they require", () => {
    const ids = PRIVACY_CLAIMS.map((claim) => claim.id);
    assert.equal(new Set(ids).size, ids.length);
    const known = new Set<string>(MECHANISMS.map((mechanism) => mechanism.id));
    for (const mechanism of MECHANISMS) {
      for (const required of "requires" in mechanism ? mechanism.requires : []) {
        assert.ok(known.has(required), `${mechanism.id} requires unknown ${required}`);
        if (mechanism.inForce) {
          assert.ok(
            isMechanismInForce(required as (typeof MECHANISMS)[number]["id"]),
            `${mechanism.id} is in force before ${required}`
          );
        }
      }
    }
  });
});
