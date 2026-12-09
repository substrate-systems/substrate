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
import { renamedBareHeader, renamedHeader } from "./renamed-headers";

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
// The resumable-session routes and the claim exchange the gateway proxies
// (add-cloud-upload-sessions); every path here is pinned by the wire contract.
export const CLOUD_UPLOAD_SESSIONS_PATH = "/upload/sessions";
export const CLOUD_UPLOAD_EXCHANGE_PATH = "/upload/exchange";
// The wire contract's client-visible upload headers. Each is read under either
// spelling and written under both, as the cell and the attach client already do.
export const CLOUD_UPLOAD_SESSION_SECRET_HEADER = renamedBareHeader("exomem-upload-secret");
export const CLOUD_UPLOAD_STATE_HEADER = renamedBareHeader("exomem-upload-state");
export const CLOUD_UPLOAD_TOKEN_HEADER = renamedBareHeader("exomem-upload-token");
export const CLOUD_UPLOAD_KIND_HEADER = renamedBareHeader("exomem-upload-kind");
// The contract's `tus_relayed` headers: the only ones a session request or
// answer carries across the gateway either way.
export const CLOUD_UPLOAD_TUS_RELAYED_HEADERS = [
  "tus-resumable",
  "upload-length",
  "upload-metadata",
  "upload-offset",
  "upload-expires",
  "location",
  "content-type",
];
// The methods the contract's session route serves; create and exchange are POST-only.
export const CLOUD_UPLOAD_SESSION_METHODS = ["HEAD", "PATCH", "GET", "DELETE"];
// The contract's `exchange.answer_headers.Location` values.
export const CLOUD_UPLOAD_EXCHANGE_LOCATIONS = ["/upload", "/upload/sessions"];
// The cell answers an upload route with one small JSON object (`cell_answer_max_bytes`).
export const CLOUD_UPLOAD_CELL_ANSWER_MAX_BYTES = 64 * 1024;
// The wire contract (contracts/cloud-upload-sessions-v1.json) names three envelope
// kinds; each route accepts only its own, so a claim or resumable ticket can never
// spend on another route's authority.
const CLOUD_UPLOAD_ENVELOPES = {
  upload: { envelope: "exomem-cloud-upload:v1:", ticket: "exomem-upload:" },
  resumable: {
    envelope: "exomem-cloud-upload-resumable:v1:",
    ticket: "exomem-upload-resumable:",
  },
  claim: { envelope: "exomem-cloud-upload-claim:v1:", ticket: "exomem-upload-claim:" },
} as const;
export type CloudUploadEnvelopeKind = keyof typeof CLOUD_UPLOAD_ENVELOPES;
// The emitted token's size bound must hold under the longest prefix a cell may pick.
const CLOUD_UPLOAD_MAX_ENVELOPE_PREFIX_CHARS = Math.max(
  ...Object.values(CLOUD_UPLOAD_ENVELOPES).map((kind) => kind.envelope.length)
);
// The cell's portable handoff contract caps one handoff at 900 seconds.
const CLOUD_UPLOAD_TTL_SECONDS = 900;
// One forwarded request; the cell checks the proof when that request starts.
const ORIGIN_PROOF_TTL_SECONDS = 60;
// Leaves room in the CLI's 16 KiB handoff input and in an ordinary HTTP header.
const CLOUD_UPLOAD_MAX_TOKEN_CHARS = 8 * 1024;
// The contract's session_capsule: a multi-GiB send outlives the handoff's 900 s.
const CLOUD_UPLOAD_SESSION_AUDIENCE = "exomem-cloud-upload-session";
const CLOUD_UPLOAD_SESSION_MAX_LIFETIME_SECONDS = 259200;
// The contract's session_id_pattern, and its patch_declared_body_max_bytes (65 MiB).
export const CLOUD_SESSION_ID_PATTERN = /^(source-)?[0-9a-f]{32}$/;
export const CLOUD_UPLOAD_PATCH_MAX_BYTES = 65 * 1024 * 1024;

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
// Exactly the contract's session_capsule.fields: the login's origin plus the
// session it opens. A capsule for one session speaks for no other.
const sessionCapsuleSchema = z.strictObject({
  ...originFields,
  v: z.literal(1),
  session_id: z.string().regex(CLOUD_SESSION_ID_PATTERN),
  iss: z.string(),
  aud: z.literal(CLOUD_UPLOAD_SESSION_AUDIENCE),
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
export type CloudUploadSession = z.infer<typeof sessionCapsuleSchema>;
export type CloudUploadHandoff = { capsule: string; ticket: string };
/** The two halves of the composite secret (contract `composite_secret`). */
export type CloudUploadSessionSecret = { capsule: string; cellSecret: string };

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
  if (
    CLOUD_UPLOAD_MAX_ENVELOPE_PREFIX_CHARS + capsule.length * 2 + 1 + 64 >
    CLOUD_UPLOAD_MAX_TOKEN_CHARS
  ) {
    throw new CloudUploadUnavailable();
  }
  return capsule;
}

/**
 * Fresh origin for one forwarded request. An upload proof also names the
 * ticket it carries, a session proof the session, and an exchange proof the
 * claim. Download and import-recipient proofs each name one target.
 * The payload field names are the wire contract's `proofs.purposes`.
 */
export function signCloudOriginProof(
  login: ActiveCloudOAuthLogin,
  key: KeyObject,
  purpose:
    | { purpose: "mcp" }
    | { purpose: "upload"; ticket: string }
    | { purpose: "upload-session"; sessionId: string }
    | { purpose: "upload-exchange"; claim: string }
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
  } else if (purpose.purpose === "upload-session") {
    payload = { purpose: "upload-session", session_id: purpose.sessionId };
  } else if (purpose.purpose === "upload-exchange") {
    payload = {
      purpose: "upload-exchange",
      claim_sha256: createHash("sha256").update(purpose.claim, "ascii").digest("hex"),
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

/** The session capsule the gateway mints on a created session (contract `session_capsule`). */
export function signCloudUploadSession(
  login: ActiveCloudOAuthLogin,
  sessionId: string,
  key: KeyObject,
  now = nowSeconds()
): Promise<string> {
  return sign(
    { session_id: sessionId },
    key,
    CLOUD_UPLOAD_SESSION_AUDIENCE,
    login,
    CLOUD_UPLOAD_SESSION_MAX_LIFETIME_SECONDS,
    now
  );
}

/**
 * The session capsule a session request's composite secret carries: the same
 * checks the route capsule gets — signature, audience, issuer as an accepted
 * resource, a lifetime within the contract's bound, and exactly its fields.
 */
export async function verifyCloudUploadSession(
  capsule: string,
  key: KeyObject,
  acceptedResources: readonly string[],
  now = nowSeconds()
): Promise<CloudUploadSession> {
  try {
    const resource = decodeJwt(capsule).iss;
    if (typeof resource !== "string" || !acceptedResources.includes(resource)) {
      throw new CloudUploadUnavailable();
    }
    const { payload } = await jwtVerify(capsule, createPublicKey(key), {
      algorithms: ["EdDSA"],
      typ: "JWT",
      issuer: resource,
      audience: CLOUD_UPLOAD_SESSION_AUDIENCE,
      requiredClaims: ["iat", "exp", "jti"],
      currentDate: new Date(now * 1000),
    });
    const session = sessionCapsuleSchema.parse(payload);
    if (
      session.exp - session.iat <= 0 ||
      session.exp - session.iat > CLOUD_UPLOAD_SESSION_MAX_LIFETIME_SECONDS ||
      session.resource !== resource
    ) {
      throw new CloudUploadUnavailable();
    }
    return session;
  } catch {
    throw new CloudUploadUnavailable();
  }
}

/** The handoff an upload's Authorization header carries; RFC 6750 schemes are case-insensitive. */
export function parseCloudUploadAuthorization(
  header: string | null,
  kind: CloudUploadEnvelopeKind = "upload"
): CloudUploadHandoff {
  const match = /^Bearer (\S+)$/i.exec(header ?? "");
  if (!match) throw new CloudUploadUnavailable();
  return parseCloudUploadEnvelope(match[1], kind);
}

/**
 * Splits `<envelope prefix><capsule as lowercase hex>:<ticket nonce>` for the
 * route's own envelope kind (contract `envelope_grammar`). Hex keeps the compact
 * JWT intact through output scrubbing; the bytes must re-encode to the same
 * hex, so a decoded capsule is exactly what was signed.
 */
function parseCloudUploadEnvelope(
  value: string,
  kind: CloudUploadEnvelopeKind
): CloudUploadHandoff {
  const { envelope, ticket } = CLOUD_UPLOAD_ENVELOPES[kind];
  if (value.length > CLOUD_UPLOAD_MAX_TOKEN_CHARS || !value.startsWith(envelope)) {
    throw new CloudUploadUnavailable();
  }
  const parts = value.slice(envelope.length).split(":");
  if (parts.length !== 2 || !LOWER_HEX.test(parts[0]) || !SHA256_HEX.test(parts[1])) {
    throw new CloudUploadUnavailable();
  }
  const capsule = Buffer.from(parts[0], "hex").toString("ascii");
  if (Buffer.from(capsule, "ascii").toString("hex") !== parts[0]) {
    throw new CloudUploadUnavailable();
  }
  return { capsule, ticket: ticket + parts[1] };
}

/**
 * Splits the composite secret at its first colon (contract `composite_secret`):
 * the gateway's session capsule as lowercase hex, then the cell's own secret,
 * which is all the cell ever sees.
 */
export function parseCloudUploadSessionSecret(header: string | null): CloudUploadSessionSecret {
  const value = header ?? "";
  const colon = value.indexOf(":");
  if (colon <= 0) throw new CloudUploadUnavailable();
  const hex = value.slice(0, colon);
  const cellSecret = value.slice(colon + 1);
  if (!LOWER_HEX.test(hex) || !cellSecret) throw new CloudUploadUnavailable();
  const capsule = Buffer.from(hex, "hex").toString("ascii");
  if (Buffer.from(capsule, "ascii").toString("hex") !== hex) {
    throw new CloudUploadUnavailable();
  }
  return { capsule, cellSecret };
}
