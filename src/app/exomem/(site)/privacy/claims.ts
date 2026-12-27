/**
 * The privacy claims of the Evermatter Cloud privacy page, each keyed to the one mechanism it rests
 * on, and the in-force state of every mechanism. The page renders a claim only while its mechanism
 * is in force (Evermatter change make-cloud-cells-operator-resistant, capability
 * cloud-operator-access, requirement "The product states its privacy boundary truthfully").
 *
 * Scope: a claim here is a statement about how a cell's content is isolated, encrypted, reachable
 * by the operator, recorded, kept out of logs or destroyed, and the disclosures that qualify
 * those statements. What we collect, why, sub-processors and your rights stay as page text.
 *
 * To bring a property into force, set its mechanism's `inForce` to true in the same change that
 * reviews the copy. A disclosure is keyed to the mechanism whose claim it qualifies, so it appears
 * and disappears with that claim. The page is global, so `inForce` means "in force for every cell
 * the page describes", not for one migrated cell. Wording of a claim whose mechanism is not in
 * force is a draft from the spec; review it when the mechanism ships. Read the whole paragraph of
 * every claim you bring into force, not only the new sentence: some sentences refer back to one
 * keyed to another mechanism ("that root key", "that moment", "that login", "such access").
 *
 * The two properties that the spec forbids us to claim are mechanisms with `neverInForce`, so a
 * claim keyed to one never renders. Whether a sentence paraphrases one of them is for the copy
 * review that the spec names; no word list or pattern decides it here.
 */

export type ClaimMode = "every" | "standard" | "tenant-locked";
export type ClaimKind = "claim" | "disclosure";

/** Facts that a claim's text reads at render time, so the text never hardcodes a configured value. */
export interface ClaimFacts {
  exportTtlHours: number;
}

export interface Mechanism {
  id: string;
  /** What the mechanism is, in one line. */
  summary: string;
  inForce: boolean;
  /** Mechanisms that must be in force before this one may be (the spec ships them together). */
  requires?: readonly string[];
  /** The mechanism that replaces this one: this one's `inForce` is cleared when that one is set. */
  retiredBy?: string;
  /**
   * Why the spec forbids claiming this property. Set only on a property that can never be in force;
   * lifting it is a spec change, made in the same change that removes this field.
   */
  neverInForce?: string;
}

export const MECHANISMS = [
  // In force today.
  {
    id: "cell-isolation",
    summary: "Each account runs in its own isolated cell, and other accounts cannot reach it.",
    inForce: true,
  },
  {
    id: "encryption-at-rest",
    summary: "A cell's volume and its backups are encrypted at rest.",
    inForce: true,
  },
  {
    id: "encryption-in-transit",
    summary: "Client connections are encrypted; the hop inside the private network is not yet.",
    inForce: true,
  },
  {
    id: "key-blind-edge",
    summary: "The internet-facing edge cannot read the keys that protect stored data.",
    inForce: true,
  },
  {
    id: "plaintext-serving",
    summary: "The cell processes content in plaintext; the edge and gateway relay it.",
    inForce: true,
  },
  {
    id: "operator-key-custody",
    summary: "Standard mode: the operator holds a cell's keys on the serving infrastructure.",
    inForce: true,
  },
  {
    id: "media-store-encryption",
    summary: "Stored originals are encrypted in the cell before they reach the object store.",
    inForce: true,
  },
  {
    id: "deliberate-operator-access",
    summary: "Reaching content is a deliberate act, used only where necessary.",
    inForce: true,
  },
  {
    id: "administrator-login",
    summary: "Day to day, operators use an administrator login to the server that runs a cell.",
    inForce: true,
    retiredBy: "routine-and-deploy-credentials",
  },
  {
    id: "emergency-credential",
    summary: "An emergency credential issued by procedure for at most an hour; not yet enforced.",
    inForce: true,
    retiredBy: "admin-presence-gate",
  },
  {
    id: "account-service-token-issuance",
    summary: "The account service can issue an access token for an account; unrecorded.",
    inForce: true,
  },
  {
    id: "cluster-audit-log",
    summary: "Cluster actions are recorded in an audit log on the server.",
    inForce: true,
    retiredBy: "access-record-and-tenant-log",
  },
  {
    id: "content-free-logs",
    summary: "Services are designed to keep content out of their logs, with tests and hand checks.",
    inForce: true,
  },
  {
    id: "owner-export",
    summary: "An owner export is a plain ZIP kept in platform storage until it expires.",
    inForce: true,
  },
  {
    id: "verified-deletion",
    summary:
      "Verified account deletion revokes access and destroys compute, storage and live keys.",
    inForce: true,
  },
  {
    id: "backup-copy-expiry",
    summary: "Backup copies expire with their custodian's schedule or are deleted by hand.",
    inForce: true,
  },
  {
    id: "media-store-deletion",
    summary: "Deletion retires the stored originals' keys, then the system deletes the copies.",
    inForce: true,
  },
  // Not in force: the properties of make-cloud-cells-operator-resistant, D1 to D6. The spec makes
  // the five claims that follow claimable once the first three are in force, so those three
  // require one another and each later property requires all three.
  {
    id: "per-cell-volume-keys",
    summary:
      "Per-cell key hierarchy and content-scratch rule: data encrypted under keys for one cell.",
    inForce: false,
    requires: ["access-record-and-tenant-log", "admin-presence-gate"],
  },
  {
    id: "access-record-and-tenant-log",
    summary:
      "Access events are recorded off the node where they cannot be erased, and shown to the tenant.",
    inForce: false,
    requires: ["per-cell-volume-keys", "admin-presence-gate"],
  },
  {
    id: "admin-presence-gate",
    summary: "Admin-tier credentials and node logins need the operator's physical presence.",
    inForce: false,
    requires: ["per-cell-volume-keys", "access-record-and-tenant-log"],
  },
  {
    // Held by require-attested-cloud-deploys; the deploy-credentials claim waits on it (D7).
    id: "attested-cloud-deploys",
    summary: "Deploys cannot reach tenant content: a deploy identity changes only attested images.",
    inForce: false,
  },
  {
    id: "routine-and-deploy-credentials",
    summary: "Routine and deploy credentials cannot read secrets or open sessions in a cell.",
    inForce: false,
    requires: [
      "per-cell-volume-keys",
      "access-record-and-tenant-log",
      "admin-presence-gate",
      "attested-cloud-deploys",
    ],
  },
  {
    id: "cell-key-destruction",
    summary:
      "Deleting a cell destroys the live copies of its keys and dates the platform backups' expiry.",
    inForce: false,
    requires: ["per-cell-volume-keys", "access-record-and-tenant-log", "admin-presence-gate"],
  },
  {
    id: "tenant-lock",
    summary:
      "Opt-in tenant lock: no platform-held copy of the cell's keys once the lock completes.",
    inForce: false,
    requires: ["per-cell-volume-keys", "access-record-and-tenant-log", "admin-presence-gate"],
  },
  // Forbidden properties (cloud-operator-access, "They SHALL NOT claim"): never in force.
  {
    id: "operator-technically-unable",
    summary: "The operator is technically unable to access a cell's content.",
    inForce: false,
    neverInForce:
      "The spec forbids it while cells run without hardware memory encryption and attestation.",
  },
  {
    id: "complete-access-record",
    summary: "The access record holds every access.",
    inForce: false,
    neverInForce:
      "Root on a node can omit or forge events before they leave it, so the record cannot be complete.",
  },
] as const satisfies readonly Mechanism[];

export type MechanismId = (typeof MECHANISMS)[number]["id"];

export interface PrivacyClaim {
  id: string;
  mechanism: MechanismId;
  /**
   * The cell mode the claim describes. The renderer does not read it, and the text of a standard
   * mode disclosure carries no qualifier today. When a tenant-locked claim comes into force, qualify
   * the standard mode disclosures ("In standard mode, ...") in the same change.
   */
  mode: ClaimMode;
  kind: ClaimKind;
  /** The page paragraph that shows the claim. Claims of one slot render in this order. */
  slot: string;
  text: string | ((facts: ClaimFacts) => string);
}

export const PRIVACY_CLAIMS = [
  // Operations and security data (list item).
  {
    id: "logs-exclude-content",
    mechanism: "content-free-logs",
    mode: "every",
    kind: "claim",
    slot: "operations-logging",
    text: "Operational logging is designed to exclude note content, queries, filenames, email addresses, tokens, and private endpoints.",
  },

  // The security boundary, paragraph 1.
  {
    id: "cell-isolation",
    mechanism: "cell-isolation",
    mode: "every",
    kind: "claim",
    slot: "boundary-storage-and-transport",
    text: "Each Evermatter Cloud account runs in its own isolated cell. Other accounts cannot reach your data.",
  },
  {
    id: "encrypted-at-rest",
    mechanism: "encryption-at-rest",
    mode: "every",
    kind: "claim",
    slot: "boundary-storage-and-transport",
    text: "Your knowledge store and its backups are encrypted at rest.",
  },
  {
    id: "encrypted-under-cell-keys",
    mechanism: "per-cell-volume-keys",
    mode: "every",
    kind: "claim",
    slot: "boundary-storage-and-transport",
    text: "Your cell's data is encrypted under keys for your cell alone.",
  },
  {
    id: "encrypted-in-transit",
    mechanism: "encryption-in-transit",
    mode: "every",
    kind: "claim",
    slot: "boundary-storage-and-transport",
    text: "Connections from your client to the service are encrypted in transit. Inside our private server network, traffic from our edge to our gateway and from the gateway to your cell is not yet encrypted; it does not cross the public internet.",
  },
  {
    id: "edge-cannot-read-keys",
    mechanism: "key-blind-edge",
    mode: "every",
    kind: "claim",
    slot: "boundary-storage-and-transport",
    text: "The internet-facing edge that receives connections cannot read the keys that protect your stored data.",
  },

  // The security boundary, paragraph 2.
  {
    id: "not-zero-knowledge",
    mechanism: "plaintext-serving",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-plaintext-and-keys",
    text: "Evermatter Cloud is not zero-knowledge or end-to-end encrypted.",
  },
  {
    id: "edge-and-gateway-see-traffic",
    mechanism: "plaintext-serving",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-plaintext-and-keys",
    text: "To search and serve your knowledge, your cell processes it in plaintext, and our edge and gateway see requests and responses as they pass through.",
  },
  {
    id: "operator-holds-cell-keys",
    mechanism: "operator-key-custody",
    mode: "standard",
    kind: "disclosure",
    slot: "boundary-plaintext-and-keys",
    text: "We hold the encryption keys for your cell's storage and backups, on the server that runs it and in encrypted recovery copies whose key we keep off our servers, so we could deliberately read your content. We do not claim otherwise.",
  },

  // The security boundary, paragraph 3: stored originals.
  {
    id: "originals-encrypted-before-upload",
    mechanism: "media-store-encryption",
    mode: "every",
    kind: "claim",
    slot: "boundary-stored-originals",
    text: "Your cell may keep stored originals, such as recordings, videos, and large files, in a separate object store at Backblaze instead of on the cell's disk. Your cell encrypts each original before it leaves the cell. Backblaze, and the internal service that carries these files between your cell and the store, see the encrypted bytes, their sizes, and object names made with a secret key, not your content or your file names. The key that decrypts the originals is wrapped under the same per-cell root key that protects your cell's storage and backups.",
  },
  {
    id: "operator-can-decrypt-originals",
    mechanism: "operator-key-custody",
    mode: "standard",
    kind: "disclosure",
    slot: "boundary-stored-originals",
    text: "We can unwrap that root key, so we could deliberately decrypt your stored originals. This is not zero-knowledge, and we make no claim that only you can read them.",
  },
  {
    id: "originals-reach-you-through-edge",
    mechanism: "plaintext-serving",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-stored-originals",
    text: "When you play, download, or export an original, your cell decrypts it. It then reaches you through our edge and gateway like any other response, and an export is a plain ZIP.",
  },

  // The security boundary, paragraph 4: operator access.
  {
    id: "no-accidental-access",
    mechanism: "deliberate-operator-access",
    mode: "every",
    kind: "claim",
    slot: "boundary-operator-access",
    text: "What we have built is that nobody sees your content by accident.",
  },
  {
    id: "routine-and-deploy-credentials-cannot-reach-content",
    mechanism: "routine-and-deploy-credentials",
    mode: "every",
    kind: "claim",
    slot: "boundary-operator-access",
    text: "Routine and deploy credentials cannot reach your content.",
  },
  {
    id: "reaching-content-needs-presence",
    mechanism: "admin-presence-gate",
    mode: "every",
    kind: "claim",
    slot: "boundary-operator-access",
    text: "Reaching your content needs the operator's physical presence.",
  },
  {
    id: "access-recorded-off-server-and-shown",
    mechanism: "access-record-and-tenant-log",
    mode: "every",
    kind: "claim",
    slot: "boundary-operator-access",
    text: "Access through the cluster API and node logins is recorded off the server, where received events cannot be erased, and is shown to you.",
  },
  {
    id: "administrator-login-reaches-data",
    mechanism: "administrator-login",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-operator-access",
    text: "Day to day, our operators use an administrator login to the server that runs your cell, and that login could reach your data and its keys.",
  },
  {
    id: "emergency-credential",
    mechanism: "emergency-credential",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-operator-access",
    text: "Reaching your content is still a deliberate act, through that login or with an emergency credential that our procedure issues for at most an hour. The cluster does not yet enforce that one-hour limit.",
  },
  {
    id: "account-service-can-issue-token",
    mechanism: "account-service-token-issuance",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-operator-access",
    text: "Our account service, which issues the access tokens your clients use, could also issue one for your account; that route is not recorded in the cluster audit log.",
  },
  {
    id: "cluster-actions-in-audit-log",
    mechanism: "cluster-audit-log",
    mode: "every",
    kind: "claim",
    slot: "boundary-operator-access",
    text: "Actions taken through the cluster, including issuing and using the emergency credential, are recorded in an audit log on the server.",
  },
  {
    id: "audit-log-limits",
    mechanism: "cluster-audit-log",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-operator-access",
    text: "What an administrator login does on the server outside the cluster is not recorded there. That log sits on a server we control, so it is a record of what happened, not tamper-proof evidence.",
  },
  {
    id: "root-can-forge-events",
    mechanism: "access-record-and-tenant-log",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-operator-access",
    text: "Root on a node can suppress or forge events before they leave it, so the record shows what it received, not everything that happened.",
  },
  {
    id: "provider-console-regains-control",
    mechanism: "admin-presence-gate",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-operator-access",
    text: "The provider account owner can still regain control of a server through the provider console.",
  },
  {
    id: "merge-rights-reach-release",
    mechanism: "routine-and-deploy-credentials",
    mode: "every",
    kind: "disclosure",
    slot: "boundary-operator-access",
    text: "Code merged to our repository can reach a release, so anyone with merge rights could ship code that reads your content. That path is public and permanent.",
  },
  {
    id: "access-only-where-necessary",
    mechanism: "deliberate-operator-access",
    mode: "every",
    kind: "claim",
    slot: "boundary-operator-access",
    text: "We use such access only where necessary to operate, support, or secure the service, or where the law requires it.",
  },
  {
    id: "logs-kept-content-free",
    mechanism: "content-free-logs",
    mode: "every",
    kind: "claim",
    slot: "boundary-operator-access",
    text: "Our services are designed to keep your content out of their logs. Automated tests check your cell's logs. After each change to the gateway or the cell controller, we also search their logs by hand.",
  },

  // The security boundary, paragraph 5: tenant-locked mode.
  {
    id: "locked-data-needs-tenant-key",
    mechanism: "tenant-lock",
    mode: "tenant-locked",
    kind: "claim",
    slot: "boundary-tenant-lock",
    text: "In tenant-locked mode, from the lock-complete date shown for your cell, stored data and backups cannot be decrypted without your key.",
  },
  {
    id: "unlocked-cell-node-attack",
    mechanism: "tenant-lock",
    mode: "tenant-locked",
    kind: "disclosure",
    slot: "boundary-tenant-lock",
    text: "In tenant-locked mode, while your cell is unlocked, a deliberate attack on the node that runs it can still reach your content.",
  },
  {
    id: "lost-recovery-code-loses-vault",
    mechanism: "tenant-lock",
    mode: "tenant-locked",
    kind: "disclosure",
    slot: "boundary-tenant-lock",
    text: "In tenant-locked mode, losing both your recovery code and every passkey loses your vault.",
  },

  // Retention, export and deletion: the export paragraph, shown while Home offers the export.
  {
    id: "export-from-home",
    mechanism: "owner-export",
    mode: "every",
    kind: "claim",
    slot: "export",
    text: ({ exportTtlHours }) =>
      `You can start an export from Home. An export is a plain ZIP of your Markdown notes and files, not encrypted to a key of your own. We keep it in our object storage, which the storage provider encrypts at rest, for up to ${exportTtlHours} hours, and then we delete it. You can download it only from Home, through a link that works for 5 minutes.`,
  },
  {
    id: "export-archive-readable",
    mechanism: "per-cell-volume-keys",
    mode: "every",
    kind: "disclosure",
    slot: "export",
    text: ({ exportTtlHours }) =>
      `An export's archive sits in platform storage, readable by us, until it expires after ${exportTtlHours} hours or a newer export replaces it.`,
  },

  // Retention, export and deletion: the deletion paragraph.
  {
    id: "deletion-from-product",
    mechanism: "verified-deletion",
    mode: "every",
    kind: "claim",
    slot: "deletion",
    text: "You can start verified account deletion from the product. Access credentials expire on their stated schedule. On deletion we revoke sessions and client access, close routing, and destroy the tenant's compute and storage and the live copies of its keys through the verified deletion workflow rather than merely hiding the account.",
  },
  {
    id: "deletion-destroys-live-key-copies",
    mechanism: "cell-key-destruction",
    mode: "every",
    kind: "claim",
    slot: "deletion",
    text: "Deleting your cell destroys the live copies of its keys. The date shown is when the platform backups taken before then expire, and the status says your copies expired only once the platform has also confirmed that none of your cell's encrypted data remains.",
  },
  {
    id: "deleted-cell-key-residue",
    mechanism: "cell-key-destruction",
    mode: "every",
    kind: "disclosure",
    slot: "deletion",
    text: "Leftover bytes of a deleted cell's wrapped keys can sit in platform backups taken after deletion until their space is reused. They open nothing once your cell's encrypted data is gone, and the date does not bound them.",
  },
  {
    id: "backup-copies-expire",
    mechanism: "backup-copy-expiry",
    mode: "every",
    kind: "claim",
    slot: "deletion",
    text: "Encrypted copies in our backups and cluster snapshots are not erased at that moment. Where our backup custodian manages an account's backups, they expire automatically, normally within about 40 days. Otherwise we delete the backup copies by hand after the deletion completes.",
  },
  {
    id: "stored-originals-deleted",
    mechanism: "media-store-deletion",
    mode: "every",
    kind: "claim",
    slot: "deletion",
    text: "Stored originals in the object store are handled apart: deletion retires the content keys for them first, so what remains is unreadable without keys that survive only in encrypted database backups until they expire. Our systems then delete the stored copies with no manual step. They hide them when the 7-day deletion grace ends, and the object store deletes the hidden copies 14 days later, so about 21 days after the deletion they are gone. Until then they remain in the store, encrypted.",
  },
  {
    id: "database-backups-expire",
    mechanism: "backup-copy-expiry",
    mode: "every",
    kind: "claim",
    slot: "deletion",
    text: "Backups of the account database, which hold your cell's keys in encrypted form, expire on their own retention schedule.",
  },
  {
    id: "deletion-records-retained",
    mechanism: "verified-deletion",
    mode: "every",
    kind: "claim",
    slot: "deletion",
    text: "Minimal billing, security, deletion-proof, and legal records may be retained for the period required to resolve disputes, prevent abuse, demonstrate deletion, or meet accounting and legal duties; they do not contain the deleted knowledge store.",
  },
] as const satisfies readonly PrivacyClaim[];

export type ClaimSlot = (typeof PRIVACY_CLAIMS)[number]["slot"];

export function isMechanismInForce(id: MechanismId): boolean {
  return MECHANISMS.some((mechanism) => mechanism.id === id && mechanism.inForce);
}

export function claimText(claim: PrivacyClaim, facts: ClaimFacts): string {
  return typeof claim.text === "function" ? claim.text(facts) : claim.text;
}

/**
 * The claims of one slot that the page may show, in order: those whose mechanism is in force.
 * `claims` defaults to the page's claims; a test passes its own to prove a claim stays hidden.
 */
export function renderedClaims(
  slot: ClaimSlot,
  claims: readonly PrivacyClaim[] = PRIVACY_CLAIMS
): readonly PrivacyClaim[] {
  return claims.filter((claim) => claim.slot === slot && isMechanismInForce(claim.mechanism));
}

/**
 * The text of one slot: an optional lead sentence, then each rendered claim, separated by single
 * spaces. Null when there is nothing to show.
 */
export function slotText(slot: ClaimSlot, facts: ClaimFacts, lead?: string): string | null {
  const parts = [
    ...(lead === undefined ? [] : [lead]),
    ...renderedClaims(slot).map((claim) => claimText(claim, facts)),
  ];
  return parts.length === 0 ? null : parts.join(" ");
}
