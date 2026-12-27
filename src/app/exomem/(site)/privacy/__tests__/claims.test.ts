import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import { loadExportTtlHours } from "@/lib/exomem-hosted/cloud-config";
import {
  MECHANISMS,
  PRIVACY_CLAIMS,
  claimText,
  isMechanismInForce,
  renderedClaims,
  type ClaimSlot,
  type Mechanism,
  type MechanismId,
  type PrivacyClaim,
} from "../claims";
import { renderPrivacyBlocks } from "./render";

// The page reads the export retention from the environment, so the expected text does too.
const facts = { exportTtlHours: loadExportTtlHours() };

const mechanisms: readonly Mechanism[] = MECHANISMS;

// The two properties that cloud-operator-access says the copy SHALL NOT claim.
const forbiddenProperties = ["operator-technically-unable", "complete-access-record"] as const;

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

/** Runs `run` while one mechanism is not in force, as after a change that clears it. */
async function withoutMechanism<T>(id: MechanismId, run: () => Promise<T>): Promise<T> {
  const mechanism = mechanisms.find((candidate) => candidate.id === id)!;
  mechanism.inForce = false;
  try {
    return await run();
  } finally {
    mechanism.inForce = true;
  }
}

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

  it("offers the export in the summary only while Home does and its claim is in force", async () => {
    const offer = "Yours to take: Export it, or delete your account";
    const without = "Yours to take: Delete your account any time";
    const offered = await renderPrivacyBlocks(true);
    assert.ok(offered.includes(offer) && !offered.includes(without));
    const withheld = await renderPrivacyBlocks(false);
    assert.ok(withheld.includes(without) && !withheld.includes(offer));
    const notInForce = await withoutMechanism("owner-export", () => renderPrivacyBlocks(true));
    assert.ok(notInForce.includes(without) && !notInForce.includes(offer));
  });

  it("hides a short line while a mechanism that it rests on is not in force", async () => {
    const shown = (await renderPrivacyBlocks(true)).join("\n");
    for (const [id, line] of [
      ["cell-isolation", "No other account can reach it"],
      ["cell-isolation", "in a space of its own"],
      ["encryption-at-rest", "Encrypted at rest: "],
      ["operator-key-custody", "Not end-to-end encrypted"],
      ["verified-deletion", "Yours to take"],
      ["backup-copy-expiry", "backup copies expire later"],
      ["media-store-deletion", "stored originals and backup copies expire later"],
    ] as const) {
      assert.ok(shown.includes(line), `"${line}" is missing from the page`);
      const page = await withoutMechanism(id, () => renderPrivacyBlocks(true));
      assert.ok(!page.join("\n").includes(line), `"${line}" shows without ${id}`);
    }
  });

  it("never marks a forbidden property in force", () => {
    for (const id of forbiddenProperties) {
      const mechanism = mechanisms.find((candidate) => candidate.id === id);
      assert.ok(mechanism, `${id} is missing`);
      assert.ok(mechanism.neverInForce, `${id} lost its reason for never being in force`);
      assert.equal(mechanism.inForce, false, `${id} is marked in force`);
    }
  });

  it("does not render a claim keyed to a forbidden property", () => {
    const slot: ClaimSlot = "boundary-operator-access";
    for (const mechanism of forbiddenProperties) {
      const fixture: PrivacyClaim = {
        id: `fixture-${mechanism}`,
        mechanism,
        mode: "every",
        kind: "claim",
        slot,
        text: "A fixture claim that the page must never show.",
      };
      const shown = renderedClaims(slot, [...PRIVACY_CLAIMS, fixture]);
      assert.ok(!shown.includes(fixture), `a claim keyed to ${mechanism} renders`);
    }
  });

  it("holds each disclosure that the spec requires, with its mode", () => {
    for (const [id, mode] of requiredDisclosures) {
      const claim = PRIVACY_CLAIMS.find((candidate) => candidate.id === id);
      assert.ok(claim, `${id} is missing`);
      assert.equal(claim.kind, "disclosure", id);
      assert.equal(claim.mode, mode, id);
    }
  });

  it("keeps claim ids unique", () => {
    const ids = PRIVACY_CLAIMS.map((claim) => claim.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("marks a mechanism in force only after the ones it requires, and clears it once retired", () => {
    const byId = new Map(mechanisms.map((mechanism) => [mechanism.id, mechanism]));
    for (const mechanism of mechanisms) {
      for (const required of mechanism.requires ?? []) {
        const prerequisite = byId.get(required);
        assert.ok(prerequisite, `${mechanism.id} requires unknown ${required}`);
        if (mechanism.inForce) {
          assert.ok(prerequisite.inForce, `${mechanism.id} is in force before ${required}`);
        }
      }
      if (mechanism.retiredBy !== undefined) {
        const successor = byId.get(mechanism.retiredBy);
        assert.ok(successor, `${mechanism.id} is retired by unknown ${mechanism.retiredBy}`);
        if (successor.inForce) {
          assert.equal(
            mechanism.inForce,
            false,
            `${mechanism.id} is in force beside its successor`
          );
        }
      }
    }
  });
});
