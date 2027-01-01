/**
 * Shared configuration surface for Exomem Cloud (design `adopt-exomem-cloud-plain-cells`).
 * This module has no side effects; nothing here runs at import time.
 */

import { createPrivateKey, type KeyObject } from "node:crypto";
import { CLOUD_CELL_ID_PATTERN } from "../exomem/cloud-cell-id";
import { cloudResourceListProblem, listedCloudResources } from "./cloud-resource-list";
import { loggedOccurrence } from "./logged-occurrence";
import { parseHostAuthority, withoutDnsRootDot } from "./public-origin";

export type EnvironmentSource = Record<string, string | undefined>;

/** Design D4's cancelled-tenant export window, `EXOMEM_CLOUD_CANCELLED_RETENTION_DAYS`. */
export const DEFAULT_CLOUD_CANCELLED_RETENTION_DAYS = 30;

/** Design D1's unpaid-invite expiry: fixed at 7 days, not independently configured. */
export const CLOUD_AWAITING_CHECKOUT_EXPIRY_DAYS = 7;

/**
 * Paddle time for one sweep lane of the reconcile cron: the unpaid-hold
 * expiry, or the lapsed-checkout settlement. Those lanes run side by side,
 * and the account deletion finish after them takes up to 8 seconds, all
 * inside the scheduler's 20-second request timeout
 * (`totalTimeoutSeconds` in ops/exomem-hosted-schedules.json).
 */
export const CLOUD_SWEEP_PADDLE_BUDGET_MS = 5_000;

export class ExomemCloudConfigurationError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(`Evermatter Cloud configuration is incomplete: ${missing.join(", ")}`);
    this.name = "ExomemCloudConfigurationError";
  }
}

export type ExomemCloudResource = Readonly<{
  /** The resource that new connections are offered: the first accepted resource. */
  mcpUrl: string;
  mcpPath: string;
  /**
   * Every resource a token may be bound to, newest first (move-cloud-to-evermatter-hosts D1).
   * Each is the same gateway on another public host, so a token for any of them is valid.
   */
  acceptedResources: readonly string[];
}>;

export type ExomemCloudConfig = ExomemCloudResource &
  Readonly<{
    cellTokenKey: Buffer;
    /**
     * Signs the origin proof of every request the gateway forwards, whatever features are on
     * (contain-cloud-controller-compromise D1). Having it never turns a feature on: artifact
     * transport and uploads each need their own switch and their own cell selection below.
     */
    artifactSigningKey?: KeyObject;
    artifactCells?: ReadonlySet<string>;
    artifactAllCells?: boolean;
    /**
     * Cells whose agents receive Cloud upload handoffs (bridge-cloud-agent-uploads).
     * Absent leaves uploads off; enabling artifact transport alone never selects a cell.
     */
    uploadCells?: ReadonlySet<string>;
    /**
     * Every cell is selected for uploads, downloads and the session routes' proofs, and
     * `uploadCells` is ignored. It follows `artifactAllCells`: only the exact value "true"
     * turns it on, and it needs uploads enabled.
     */
    uploadAllCells?: boolean;
    /**
     * The gateway serves the resumable session routes
     * (add-cloud-upload-sessions). The routes still need a cell selected for
     * uploads above, so the flag alone changes nothing without the upload
     * feature and its cell list.
     */
    uploadSessionsEnabled?: boolean;
    /** The gateway answers the Cloud transfer tools itself; off sends every call to the cell. */
    transferToolsEnabled?: boolean;
  }>;

function requiredValue(env: EnvironmentSource, name: string, missing: string[]): string {
  const value = env[name]?.trim();
  if (!value) missing.push(name);
  return value ?? "";
}

// Exactly 64 lowercase-or-uppercase hex characters -- a raw 32-byte key,
// nothing shorter or padded (security review finding 15). A key that merely
// decoded to >=32 bytes used to pass; a stray trailing byte or a
// copy-pasted 128-char key from the wrong system now fails config load
// instead of silently deriving cell tokens from an unintended-length key.
const CELL_TOKEN_KEY_HEX = /^[0-9a-f]{64}$/i;

/**
 * Loads the Cloud resource URL and the gateway's mount path, without the
 * cell-bearer key. The OAuth and status routes run on Vercel and need only
 * the resource; C4 gives `cell_token_key` to the gateway and cellctl alone,
 * so the web app never has to hold it. Throws only when a caller actually
 * needs this.
 */
export function loadExomemCloudResource(env: EnvironmentSource = process.env): ExomemCloudResource {
  const missing: string[] = [];
  const mcpUrl = requiredValue(env, "EXOMEM_CLOUD_MCP_URL", missing);
  const mcpPath = requiredValue(env, "EXOMEM_CLOUD_MCP_PATH", missing);
  if (missing.length) throw new ExomemCloudConfigurationError(missing);
  return withAcceptedResources(env, mcpUrl, mcpPath);
}

// Configuration loads on every request, before authentication, so any client can drive this count.
let unusableResourceListLoads = 0;

/**
 * `EXOMEM_CLOUD_MCP_URLS` lists the accepted resources, newest first, separated by commas.
 * Unset, the single `EXOMEM_CLOUD_MCP_URL` is the only one, as before. Each entry must be an
 * HTTPS URL on the gateway's mount path, and the list must still accept `EXOMEM_CLOUD_MCP_URL`,
 * so a configuration change can never strand the tokens issued for it.
 *
 * The web build and the gateway readiness check refuse an unusable list (cloud-resource-list.ts).
 * If one is still loaded at runtime, it reads as unset and logs the variable name only, like the
 * signing key below: the single resource keeps existing connections working, whereas a throw here
 * would fail every /mcp request and OAuth exchange for every tenant.
 */
function withAcceptedResources(
  env: EnvironmentSource,
  mcpUrl: string,
  mcpPath: string
): ExomemCloudResource {
  const listed = listedCloudResources(env);
  if (!listed.length) return { mcpUrl, mcpPath, acceptedResources: [mcpUrl] };
  const problem = cloudResourceListProblem({
    EXOMEM_CLOUD_MCP_URLS: env.EXOMEM_CLOUD_MCP_URLS,
    EXOMEM_CLOUD_MCP_URL: mcpUrl,
    EXOMEM_CLOUD_MCP_PATH: mcpPath,
  });
  if (problem) {
    unusableResourceListLoads += 1;
    if (loggedOccurrence(unusableResourceListLoads)) {
      console.warn({
        event: "exomem_cloud_resource_list_invalid",
        variable: "EXOMEM_CLOUD_MCP_URLS",
        count: unusableResourceListLoads,
      });
    }
    return { mcpUrl, mcpPath, acceptedResources: [mcpUrl] };
  }
  return { mcpUrl: listed[0], mcpPath, acceptedResources: listed };
}

/**
 * The accepted resource on the request's public host, or the advertised one when the host is
 * not listed. It only chooses which resource a challenge or metadata document names; it grants
 * nothing, because a token is valid for any accepted resource.
 */
export function cloudResourceForHost(
  config: Pick<ExomemCloudResource, "acceptedResources" | "mcpUrl" | "mcpPath">,
  host: string | null | undefined
): string {
  const authority = parseHostAuthority(host, "https:");
  const candidate =
    authority && !authority.port
      ? `https://${withoutDnsRootDot(authority.hostname)}${config.mcpPath}`
      : null;
  return candidate && config.acceptedResources.includes(candidate) ? candidate : config.mcpUrl;
}

/**
 * The app origin whose OAuth issuer the metadata of `resource` names, or null when the resource's
 * host is none of them and sits under none of them (move-cloud-to-evermatter-hosts D4). An MCP
 * host under the company site thus keeps the company issuer, and one under the product site gets
 * the product site's, whatever the gateway's base URL says.
 */
export function cloudIssuerOrigin(resource: string, appOrigins: readonly string[]): string | null {
  // App origins already serve metadata naming their own issuer, so a host match needs no host list.
  const host = new URL(resource).hostname;
  const pairs = (origin: string) => {
    const appHost = new URL(origin).hostname;
    return host === appHost || host.endsWith(`.${appHost}`);
  };
  return appOrigins.find(pairs) ?? null;
}

/** Why an accepted resource has no issuer to name, or null when every one pairs with an app origin. */
export function cloudIssuerPairingProblem(
  acceptedResources: readonly string[],
  appOrigins: readonly string[]
): string | null {
  const unpaired = acceptedResources.find((resource) => !cloudIssuerOrigin(resource, appOrigins));
  if (!unpaired) return null;
  return `Cloud resource ${unpaired} is on none of the app origins' hosts (${appOrigins.join(", ")}): set EVERMATTER_SITE_ORIGIN to the site it is under, or remove it from EXOMEM_CLOUD_MCP_URLS`;
}

/** Whether a token or request bound to `resource` belongs to this Cloud. */
export function isAcceptedCloudResource(
  config: Pick<ExomemCloudResource, "acceptedResources">,
  resource: string | null | undefined
): resource is string {
  return typeof resource === "string" && config.acceptedResources.includes(resource);
}

/**
 * The Cloud MCP address for a page or status that shows it, or null when the deployment
 * lacks it. A display shows the gap instead of failing or guessing an address.
 */
export function exomemCloudMcpUrlOrNull(env: EnvironmentSource = process.env): string | null {
  try {
    return loadExomemCloudResource(env).mcpUrl;
  } catch (error) {
    if (error instanceof ExomemCloudConfigurationError) return null;
    throw error;
  }
}

const ARTIFACT_SIGNING_KEY_ENV = "EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY";

/**
 * Loads the Cloud resource plus the cell-bearer derivation key (C4), for the
 * gateway, which derives each cell's bearer.
 *
 * The cancelled-tenant retention window is `DEFAULT_CLOUD_CANCELLED_RETENTION_DAYS`,
 * a fixed constant (security review finding 9d) -- no `EXOMEM_CLOUD_CANCELLED_RETENTION_DAYS`
 * env override exists, so every deployment computes the same 30-day export window.
 */
export function loadExomemCloudConfig(env: EnvironmentSource = process.env): ExomemCloudConfig {
  const missing: string[] = [];
  const mcpUrl = requiredValue(env, "EXOMEM_CLOUD_MCP_URL", missing);
  const mcpPath = requiredValue(env, "EXOMEM_CLOUD_MCP_PATH", missing);
  const rawKey = requiredValue(env, "EXOMEM_CLOUD_CELL_TOKEN_KEY", missing);
  if (missing.length) throw new ExomemCloudConfigurationError(missing);

  if (!CELL_TOKEN_KEY_HEX.test(rawKey)) {
    throw new ExomemCloudConfigurationError(["EXOMEM_CLOUD_CELL_TOKEN_KEY"]);
  }
  const cellTokenKey = Buffer.from(rawKey, "hex");
  const transferToolsEnabled =
    env.EXOMEM_CLOUD_TRANSFER_TOOLS_ENABLED?.trim().toLowerCase() === "true";

  const transport = env.EXOMEM_CLOUD_ARTIFACT_TRANSPORT_ENABLED?.trim().toLowerCase();
  const transportEnabled = transport === "1" || transport === "true";
  // Exactly "true" turns uploads on, the same reading as the transfer-tools switch.
  const uploadsEnabled = env.EXOMEM_CLOUD_UPLOAD_ENABLED?.trim().toLowerCase() === "true";
  // The session routes read the same way (add-cloud-upload-sessions D4).
  // The flag alone can serve nothing: every session route also needs an upload
  // cell, so it never joins featureNeedsKey — that would only demand the key
  // for a route that cannot answer.
  const uploadSessionsEnabled =
    env.EXOMEM_CLOUD_UPLOAD_SESSIONS_ENABLED?.trim().toLowerCase() === "true";
  // Loaded whenever it is set, so the gateway can sign a proof for every cell, not only the cells
  // that a feature selects.
  const featureNeedsKey = transportEnabled || uploadsEnabled;
  const artifactSigningKey = loadArtifactSigningKey(env, featureNeedsKey);
  const resource = withAcceptedResources(env, mcpUrl, mcpPath);
  if (!featureNeedsKey) {
    return {
      ...resource,
      cellTokenKey,
      ...(artifactSigningKey ? { artifactSigningKey } : {}),
      uploadSessionsEnabled,
      transferToolsEnabled,
    };
  }
  const artifactCells = transportEnabled
    ? cellIdList(env, "EXOMEM_CLOUD_ARTIFACT_CELL_IDS")
    : undefined;
  const uploadCells = uploadsEnabled ? cellIdList(env, "EXOMEM_CLOUD_UPLOAD_CELL_IDS") : undefined;
  // Same reading as the artifact switch above: exactly "true", anything else is off and never throws.
  const uploadAllCells = uploadsEnabled && env.EXOMEM_CLOUD_UPLOAD_ALL_CELLS === "true";
  // The deployment emits exactly "true" to select every cell, or leaves the
  // variable unset. Any other value reads as off, which is the safe direction
  // for a switch that widens fetch authority. It must not throw: the gateway
  // loads this on every request, its readiness check never loads it, and a
  // throw would let a rollout pass and then fail every request.
  const allCells = transportEnabled && env.EXOMEM_CLOUD_ARTIFACT_ALL_CELLS === "true";
  // A feature that signs artifact grants or upload routes cannot run without the key.
  if (!artifactSigningKey) throw new ExomemCloudConfigurationError([ARTIFACT_SIGNING_KEY_ENV]);
  return {
    ...resource,
    cellTokenKey,
    artifactSigningKey,
    ...(artifactCells ? { artifactCells, artifactAllCells: allCells } : {}),
    ...(uploadCells ? { uploadCells, uploadAllCells } : {}),
    uploadSessionsEnabled,
    transferToolsEnabled,
  };
}

// Configuration loads on every request, before authentication, so any client can drive this count.
let unusableArtifactKeyLoads = 0;

/**
 * The gateway's request-signing key: one Ed25519 key for origin proofs, artifact grants and
 * upload routes, each with its own audience, and for the secrets behind agent download
 * tickets, under their own label. Unset or blank is absent.
 *
 * A value that is set and is not an Ed25519 private key fails the configuration when a feature
 * needs the key. Otherwise it reads as unset and logs the variable name only, on the 1st, 2nd,
 * 4th, 8th... load: every cell then reports the request as unproven, whereas a throw here would
 * fail every /mcp request and OAuth discovery for every tenant, which costs far more than the
 * missing proof.
 */
function loadArtifactSigningKey(
  env: EnvironmentSource,
  featureNeedsKey: boolean
): KeyObject | undefined {
  const pem = env[ARTIFACT_SIGNING_KEY_ENV];
  if (!pem?.trim()) return undefined;
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === "ed25519") return key;
  } catch {
    // Key parser errors may echo supplied material; keep failures and logs value-free.
  }
  if (featureNeedsKey) throw new ExomemCloudConfigurationError([ARTIFACT_SIGNING_KEY_ENV]);
  unusableArtifactKeyLoads += 1;
  if (loggedOccurrence(unusableArtifactKeyLoads)) {
    console.warn({
      event: "exomem_cloud_artifact_signing_key_invalid",
      variable: ARTIFACT_SIGNING_KEY_ENV,
      count: unusableArtifactKeyLoads,
    });
  }
  return undefined;
}

/**
 * The key that signs export and import grants (contain-cloud-controller-compromise D4):
 * an Ed25519 private key in PEM form, apart from the gateway's request-signing key, so a
 * gateway compromise cannot authorize an export. Only the web app reads it.
 *
 * Absent, the control plane signs no grant and the cells log `grant_missing`. A value that
 * is not an Ed25519 private key is treated the same way and logged by name only: while the
 * cells report and do not refuse, a mistyped key must not stop an owner's export or import.
 */
const CLOUD_GRANT_SIGNING_KEY_ENV = "EXOMEM_CLOUD_GRANT_SIGNING_KEY";

export function loadCloudGrantSigningKey(
  env: EnvironmentSource = process.env
): KeyObject | undefined {
  return loadEd25519SigningKey(env, CLOUD_GRANT_SIGNING_KEY_ENV);
}

/**
 * The secret that authenticates the platform executor's request for a restore permission
 * (contain-cloud-controller-compromise D4): at least 32 characters, held by the executor and the
 * web app, never by the cell controller. The route signs with `EXOMEM_CLOUD_GRANT_SIGNING_KEY`.
 *
 * Absent, shorter or holding any character outside printable ASCII (a trailing newline, a BOM, a
 * space), the route answers 404 and signs nothing. Neither side trims: JavaScript and Python do not
 * agree on what whitespace is, so one side trimming would sign with a different key than the other.
 * The executor applies the same rule at its startup (`cloud_executor_service.py`).
 */
const CLOUD_RESTORE_EXECUTOR_SECRET_ENV = "EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET";
const RESTORE_EXECUTOR_SECRET_MIN_LENGTH = 32;
// A shape check on a credential, not a reading of meaning: printable ASCII with no whitespace.
const RESTORE_EXECUTOR_SECRET_SHAPE = /^[\x21-\x7e]+$/;

export function loadCloudRestoreExecutorSecret(
  env: EnvironmentSource = process.env
): string | undefined {
  const secret = env[CLOUD_RESTORE_EXECUTOR_SECRET_ENV];
  return secret &&
    secret.length >= RESTORE_EXECUTOR_SECRET_MIN_LENGTH &&
    RESTORE_EXECUTOR_SECRET_SHAPE.test(secret)
    ? secret
    : undefined;
}

/**
 * The key that signs each cell's deletion grant (automate-cell-storage-deletion
 * D1): an Ed25519 private key in PEM form, apart from the operation grant key,
 * so the operator turns purges on independently of exports and imports. Only
 * the web app reads it; the executors hold only the matching public key.
 *
 * Absent, Substrate signs no grant and nothing purges. A value that is not an
 * Ed25519 private key is treated the same way and logged by name only: a
 * mistyped key must not stop a cell's deletion.
 */
const CLOUD_DELETION_GRANT_SIGNING_KEY_ENV = "EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY";

export function loadCloudDeletionGrantSigningKey(
  env: EnvironmentSource = process.env
): KeyObject | undefined {
  return loadEd25519SigningKey(env, CLOUD_DELETION_GRANT_SIGNING_KEY_ENV);
}

function loadEd25519SigningKey(env: EnvironmentSource, variable: string): KeyObject | undefined {
  const pem = env[variable]?.trim();
  if (!pem) return undefined;
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === "ed25519") return key;
  } catch {
    // Key parser errors may echo supplied material; fall through to the value-free warning.
  }
  console.warn({ event: "exomem_cloud_grant_key_invalid", variable });
  return undefined;
}

/** A Cloud cell ID: 16 lowercase base32 characters. */
export { CLOUD_CELL_ID_PATTERN };

function cellIdList(env: EnvironmentSource, name: string): ReadonlySet<string> {
  let cells: unknown;
  try {
    cells = JSON.parse(env[name] ?? "");
  } catch {
    throw new ExomemCloudConfigurationError([name]);
  }
  if (
    !Array.isArray(cells) ||
    cells.length > 1024 ||
    cells.some((cell) => typeof cell !== "string" || !CLOUD_CELL_ID_PATTERN.test(cell))
  ) {
    throw new ExomemCloudConfigurationError([name]);
  }
  return new Set(cells as string[]);
}

/**
 * Whether a connected service is offered on this cell: exactly `true` in the service's `_ALL_CELLS`
 * variable, or the cell in the JSON array of its `_CELL_IDS` variable. Unset is off. A list that
 * cannot be read is off too and logged by name only, because neither Home nor a call may fail on it.
 */
function offeredOnCell(service: string, cellId: string, env: EnvironmentSource): boolean {
  if (env[`${service}_ALL_CELLS`] === "true") return true;
  const variable = `${service}_CELL_IDS`;
  if (!env[variable]?.trim()) return false;
  try {
    return cellIdList(env, variable).has(cellId);
  } catch {
    console.warn({ event: "exomem_source_connection_cells_invalid", variable });
    return false;
  }
}

/** Whether Home offers to connect a ListenBrainz account to the person on this cell. */
export function sourceConnectionsOffered(
  cellId: string,
  env: EnvironmentSource = process.env
): boolean {
  return offeredOnCell("EXOMEM_CLOUD_SOURCE_CONNECTION", cellId, env);
}

/**
 * Whether playlists can go to Soundiiz from this cell. Home then offers the switch, and the gateway
 * signs when the person has it on. The web app and the gateway each read their own environment.
 */
export function soundiizOffered(cellId: string, env: EnvironmentSource = process.env): boolean {
  return offeredOnCell("EXOMEM_CLOUD_SOUNDIIZ", cellId, env);
}

// Read on every request, so any client can drive this count.
let unreadableUploadPagePassReads = 0;

/**
 * Whether the gateway gives this cell a pass for upload links (take-a-file-by-link D1): `all`, or
 * the cell in a JSON array of cell IDs. Unset and `off` are off. A value that cannot be read is off
 * too and logged by name only, because a call may not fail on it. It decides only who gets a pass:
 * a pass that is out still opens, whatever this says.
 *
 * A deployment sets `EVERMATTER_CLOUD_UPLOAD_PAGE_PASS`, which the gateway's start moves to the name
 * that is read here (env-aliases.ts).
 */
export function uploadPagePassOffered(
  cellId: string,
  env: EnvironmentSource = process.env
): boolean {
  const variable = "EXOMEM_CLOUD_UPLOAD_PAGE_PASS";
  const value = env[variable]?.trim();
  if (!value || value === "off") return false;
  if (value === "all") return true;
  try {
    return cellIdList(env, variable).has(cellId);
  } catch {
    unreadableUploadPagePassReads += 1;
    if (loggedOccurrence(unreadableUploadPagePassReads)) {
      console.warn({
        event: "exomem_cloud_upload_page_pass_invalid",
        // The name that the deployment sets.
        variable: "EVERMATTER_CLOUD_UPLOAD_PAGE_PASS",
        count: unreadableUploadPagePassReads,
      });
    }
    return false;
  }
}

/** A lowercase registry path with an optional `:port` on the host; no tag and no `@digest`. */
const CELL_IMAGE_REPOSITORY_PATTERN = /^[a-z0-9._-]+(:[0-9]+)?(\/[a-z0-9._-]+)*$/;

/**
 * The current cell image repository, one of those D5's release control
 * (cloud-release.ts) validates against (security review finding 10):
 * `cell_image` and a cell's `desired_image` override must be exactly `<a
 * configured repository (current or previous)>@sha256:<64 lowercase hex>`,
 * never a mutable tag -- a tag can be repointed after the fact, so pinning
 * to one would let the image a cell actually runs drift silently out from
 * under an operator's own release record. Its own env var,
 * not a field on `ExomemCloudConfig`: only the release module needs it, and
 * folding it into the shared config would force every one of that type's
 * many other callers (the gateway, OAuth routes, status) to carry a value
 * that has nothing to do with them.
 */
function loadCloudCellImageRepository(env: EnvironmentSource = process.env): string {
  const repository = env.EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY?.trim();
  // Checks shape, not meaning: a mixed-case or tagged value would silently refuse every image.
  if (!repository || !CELL_IMAGE_REPOSITORY_PATTERN.test(repository)) {
    throw new ExomemCloudConfigurationError(["EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY"]);
  }
  return repository;
}

/**
 * The repositories a cell image may come from: the current one, and the
 * optional `EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY_PREVIOUS` that published the
 * releases before the image moved, so a rollback to one of them stays
 * possible. Published images are never renamed, so an old release keeps the
 * repository it was published under.
 */
export function loadCloudCellImageRepositories(env: EnvironmentSource = process.env): string[] {
  const previous = env.EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY_PREVIOUS?.trim();
  // Checks shape, not meaning: a mixed-case or tagged value would silently refuse every old image.
  if (previous && !CELL_IMAGE_REPOSITORY_PATTERN.test(previous)) {
    throw new ExomemCloudConfigurationError(["EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY_PREVIOUS"]);
  }
  return [loadCloudCellImageRepository(env), ...(previous ? [previous] : [])];
}

/**
 * The staging endpoint that presigns every protected export link. It must name
 * the same endpoint as the executor's `EXOMEM_EXECUTOR_STAGING_ENDPOINT`; unset
 * or unusable refuses every protected link.
 */
export function loadCloudExportStagingHost(env: EnvironmentSource = process.env): string | null {
  const raw = env.EXOMEM_CLOUD_EXPORT_STAGING_ENDPOINT?.trim();
  if (!raw) return null;
  try {
    const endpoint = new URL(raw);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname !== "/" ||
      endpoint.search ||
      endpoint.hash
    ) {
      return null;
    }
    return endpoint.host;
  } catch {
    return null;
  }
}

/** The cell controller's default for `EXOMEM_EXPORT_TTL_HOURS`. */
const DEFAULT_EXPORT_TTL_HOURS = 24;

/**
 * How long a ready export stays at the object store, for the privacy page.
 * The cell controller enforces it with its own copy of the same setting, so
 * both deployments must set the same value. A malformed value fails loudly
 * rather than letting the policy state a time the controller does not use.
 */
export function loadExportTtlHours(env: EnvironmentSource = process.env): number {
  const raw = env.EXOMEM_EXPORT_TTL_HOURS?.trim();
  if (!raw) return DEFAULT_EXPORT_TTL_HOURS;
  const hours = Number(raw);
  if (!Number.isSafeInteger(hours) || hours < 1) {
    throw new ExomemCloudConfigurationError(["EXOMEM_EXPORT_TTL_HOURS"]);
  }
  return hours;
}
