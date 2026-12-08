/**
 * Signed upload routing and login origin for Cloud cells
 * (bridge-cloud-agent-uploads). Neither object carries a bearer: the cell's
 * single-use ticket stays the upload authority, and these name whose it is.
 */
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { decodeJwt, jwtVerify, type JWTPayload } from "jose";
import { z } from "zod";
import { cloudImportRecipientBinding } from "../lib/exomem/cloud-import-contract";
import type { ExomemCloudConfig } from "../lib/exomem-hosted/cloud-config";
import { signCloudJwt } from "../lib/exomem-hosted/cloud-jwt";
import type { ActiveCloudOAuthLogin } from "../lib/exomem-hosted/cloud-oauth";
import { renamedHeader } from "./renamed-headers";

// Version 1 of the protocol; the Exomem cell verifies the same names and formats.
const CLOUD_ORIGIN_AUDIENCE = "exomem-cloud-origin";
const CLOUD_UPLOAD_ROUTE_AUDIENCE = "exomem-cloud-upload-route";
const IMPORT_RECIPIENT_REPLY_AUDIENCE = "exomem-import-recipient-response";
const IMPORT_RECIPIENT_REPLY_LIFETIME_SECONDS = 10;
// Each proof header reaches the cell under both spellings: a cell on a
// release before the rename reads only `x-exomem-*`.
export const CLOUD_ORIGIN_HEADER = renamedHeader("x-exomem-cloud-origin");
export const CLOUD_UPLOAD_ROUTE_HEADER = renamedHeader("x-exomem-cloud-upload-route");
export const CLOUD_UPLOAD_TICKET_HEADER = renamedHeader("x-exomem-cloud-upload-ticket");
export const CLOUD_UPLOAD_PATH = "/upload";
export const CLOUD_DOWNLOAD_PATH = "/download";
// The cell's own well-known path, served unauthenticated inside the cluster;
// the gateway's credential check is the boundary (add-cloud-service-credentials D6).
export const CLOUD_DISCOVERY_PATH = "/.well-known/exomem-cell";
const CLOUD_UPLOAD_PREFIX = "exomem-cloud-upload:v1:";
const CELL_TICKET_PREFIX = "exomem-upload:";
// The cell's portable handoff contract caps one handoff at 900 seconds.
const CLOUD_UPLOAD_TTL_SECONDS = 900;
// One forwarded request; the cell checks the proof when that request starts.
const ORIGIN_PROOF_TTL_SECONDS = 60;
// Leaves room in the CLI's 16 KiB handoff input and in an ordinary HTTP header.
const CLOUD_UPLOAD_MAX_TOKEN_CHARS = 8 * 1024;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const LOWER_HEX = /^(?:[0-9a-f]{2})+$/;

const originFields = {
  tenant_id: z.uuid(),
  cell_id: z.string().regex(/^[a-z2-7]{16}$/),
  client_id: z.string().min(1),
  grant_id: z.uuid(),
  family_id: z.uuid(),
  resource: z.url(),
};
const originSchema = z.strictObject(originFields);
const routeSchema = z.strictObject({
  ...originFields,
  v: z.literal(1),
  upload_url: z.url(),
  iss: z.string(),
  aud: z.literal(CLOUD_UPLOAD_ROUTE_AUDIENCE),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.uuid(),
});
const importRecipientReplySchema = cloudImportRecipientBinding.extend({
  aud: z.literal(IMPORT_RECIPIENT_REPLY_AUDIENCE),
  iat: z.int(),
  exp: z.int(),
  cell_id: originFields.cell_id,
  serving_pod_uid: z.uuid(),
  challenge: z.uuid(),
});
const importRecipientReplyToken = z.strictObject({ signed_recipient: z.string().min(1) });

export type CloudOAuthOrigin = z.infer<typeof originSchema>;
export type CloudUploadRoute = z.infer<typeof routeSchema>;
export type CloudUploadHandoff = { capsule: string; ticket: string };

class CloudUploadUnavailable extends Error {
  constructor() {
    super("Cloud upload authority is unavailable");
    this.name = "CloudUploadUnavailable";
  }
}

/** Whether the gateway issues and accepts upload handoffs for this cell. */
export function cloudUploadEnabled(config: ExomemCloudConfig, cellId: string): boolean {
  return Boolean(config.artifactSigningKey && config.uploadCells?.has(cellId));
}

export function cloudOAuthOrigin(login: ActiveCloudOAuthLogin): CloudOAuthOrigin {
  return originSchema.parse({
    tenant_id: login.tenantId,
    cell_id: login.cellId,
    client_id: login.clientId,
    grant_id: login.grantId,
    family_id: login.familyId,
    resource: login.resource,
  });
}

export function sameCloudOrigin(left: CloudOAuthOrigin, right: CloudOAuthOrigin): boolean {
  return (Object.keys(originFields) as Array<keyof CloudOAuthOrigin>).every(
    (field) => left[field] === right[field]
  );
}

/**
 * The fixed upload endpoint beside the resource. HTTPS, or HTTP on a literal
 * loopback address: the same rule the Exomem CLI applies before sending bytes.
 */
function cloudUploadUrl(resource: string): string {
  const endpoint = new URL(CLOUD_UPLOAD_PATH, resource);
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  const loopback =
    (isIP(host) === 4 && host.startsWith("127.")) || (isIP(host) === 6 && host === "::1");
  if (
    !(endpoint.protocol === "https:" || (endpoint.protocol === "http:" && loopback)) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new CloudUploadUnavailable();
  }
  return endpoint.href;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sign(
  payload: JWTPayload,
  key: KeyObject,
  audience: string,
  login: ActiveCloudOAuthLogin,
  lifetime: number,
  now: number
): Promise<string> {
  return signCloudJwt(
    { v: 1, ...cloudOAuthOrigin(login), ...payload },
    { key, audience, lifetimeSeconds: lifetime, now, issuer: login.resource }
  );
}

/** The routing capsule an upload handoff carries; the cell embeds it in its token. */
export async function signCloudUploadRoute(
  login: ActiveCloudOAuthLogin,
  key: KeyObject,
  now = nowSeconds()
): Promise<string> {
  const capsule = await sign(
    { upload_url: cloudUploadUrl(login.resource) },
    key,
    CLOUD_UPLOAD_ROUTE_AUDIENCE,
    login,
    CLOUD_UPLOAD_TTL_SECONDS,
    now
  );
  // The emitted token hexes the capsule; refuse an identity too long to fit, never truncate it.
  if (CLOUD_UPLOAD_PREFIX.length + capsule.length * 2 + 1 + 64 > CLOUD_UPLOAD_MAX_TOKEN_CHARS) {
    throw new CloudUploadUnavailable();
  }
  return capsule;
}

/**
 * Fresh origin for one forwarded request. An upload proof also names the
 * ticket it carries. Download and import-recipient proofs each name one target.
 */
export function signCloudOriginProof(
  login: ActiveCloudOAuthLogin,
  key: KeyObject,
  purpose:
    | { purpose: "mcp" }
    | { purpose: "upload"; ticket: string }
    | { purpose: "download"; path: string }
    | {
        purpose: "import-recipient";
        importId: string;
        servingPodUid: string;
        storageBindingId: string;
        registrationId: string;
      },
  now = nowSeconds()
): Promise<string> {
  let payload: JWTPayload;
  if (purpose.purpose === "upload") {
    payload = {
      purpose: "upload",
      ticket_sha256: createHash("sha256").update(purpose.ticket, "ascii").digest("hex"),
    };
  } else if (purpose.purpose === "download" || purpose.purpose === "import-recipient") {
    const target = purpose.purpose === "download" ? purpose.path : purpose.importId;
    // The cell hashes the same decoded query value over its UTF-8 bytes.
    payload = {
      purpose: purpose.purpose,
      target_sha256: createHash("sha256").update(target, "utf8").digest("hex"),
      ...(purpose.purpose === "import-recipient"
        ? {
            serving_pod_uid: purpose.servingPodUid,
            storage_binding_id: purpose.storageBindingId,
            registration_id: purpose.registrationId,
          }
        : {}),
    };
  } else {
    payload = { purpose: "mcp" };
  }
  return sign(payload, key, CLOUD_ORIGIN_AUDIENCE, login, ORIGIN_PROOF_TTL_SECONDS, now);
}

export async function verifyImportRecipientReply(
  body: unknown,
  replyKey: Buffer,
  proof: string,
  expected: {
    cellId: string;
    importId: string;
    podUid: string;
    storageBindingId: string;
    registrationId: string;
  }
) {
  const { signed_recipient } = importRecipientReplyToken.parse(body);
  const key = createPublicKey({ key: replyKey, format: "der", type: "spki" });
  const verified = await jwtVerify(signed_recipient, key, {
    typ: "JWT",
    algorithms: ["EdDSA"],
    audience: IMPORT_RECIPIENT_REPLY_AUDIENCE,
    maxTokenAge: IMPORT_RECIPIENT_REPLY_LIFETIME_SECONDS,
  });
  const reply = importRecipientReplySchema.parse(verified.payload);
  const lifetime = reply.exp - reply.iat;
  if (
    lifetime <= 0 ||
    lifetime > IMPORT_RECIPIENT_REPLY_LIFETIME_SECONDS ||
    reply.cell_id !== expected.cellId ||
    reply.import_id !== expected.importId ||
    reply.serving_pod_uid !== expected.podUid ||
    reply.storage_binding_id !== expected.storageBindingId ||
    reply.registration_id !== expected.registrationId ||
    reply.challenge !== decodeJwt(proof).jti
  ) {
    return null;
  }
  return {
    import_id: reply.import_id,
    recipient: reply.recipient,
    storage_binding_id: reply.storage_binding_id,
    registration_id: reply.registration_id,
  };
}

export async function verifyCloudUploadRoute(
  capsule: string,
  key: KeyObject,
  acceptedResources: readonly string[],
  now = nowSeconds()
): Promise<CloudUploadRoute> {
  try {
    // The capsule is issued under its login's resource; read which one before verifying, and
    // verify only against an accepted resource.
    const resource = decodeJwt(capsule).iss;
    if (typeof resource !== "string" || !acceptedResources.includes(resource)) {
      throw new CloudUploadUnavailable();
    }
    const { payload } = await jwtVerify(capsule, createPublicKey(key), {
      algorithms: ["EdDSA"],
      typ: "JWT",
      issuer: resource,
      audience: CLOUD_UPLOAD_ROUTE_AUDIENCE,
      requiredClaims: ["iat", "exp", "jti"],
      currentDate: new Date(now * 1000),
    });
    const route = routeSchema.parse(payload);
    if (
      route.exp - route.iat > CLOUD_UPLOAD_TTL_SECONDS ||
      route.resource !== resource ||
      route.upload_url !== cloudUploadUrl(resource)
    ) {
      throw new CloudUploadUnavailable();
    }
    return route;
  } catch {
    throw new CloudUploadUnavailable();
  }
}

/** The handoff an upload's Authorization header carries; RFC 6750 schemes are case-insensitive. */
export function parseCloudUploadAuthorization(header: string | null): CloudUploadHandoff {
  const match = /^Bearer (\S+)$/i.exec(header ?? "");
  if (!match) throw new CloudUploadUnavailable();
  return parseCloudUploadEnvelope(match[1]);
}

/**
 * Splits `exomem-cloud-upload:v1:<capsule as lowercase hex>:<ticket nonce>`.
 * Hex keeps the compact JWT intact through output scrubbing; the bytes must
 * re-encode to the same hex, so a decoded capsule is exactly what was signed.
 */
function parseCloudUploadEnvelope(value: string): CloudUploadHandoff {
  if (value.length > CLOUD_UPLOAD_MAX_TOKEN_CHARS || !value.startsWith(CLOUD_UPLOAD_PREFIX)) {
    throw new CloudUploadUnavailable();
  }
  const parts = value.slice(CLOUD_UPLOAD_PREFIX.length).split(":");
  if (parts.length !== 2 || !LOWER_HEX.test(parts[0]) || !SHA256_HEX.test(parts[1])) {
    throw new CloudUploadUnavailable();
  }
  const capsule = Buffer.from(parts[0], "hex").toString("ascii");
  if (Buffer.from(capsule, "ascii").toString("hex") !== parts[0]) {
    throw new CloudUploadUnavailable();
  }
  return { capsule, ticket: CELL_TICKET_PREFIX + parts[1] };
}
