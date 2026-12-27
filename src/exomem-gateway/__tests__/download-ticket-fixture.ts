import { createHash, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExomemCloudConfig } from "../../lib/exomem-hosted/cloud-config";
import type { ActiveCloudOAuthLogin } from "../../lib/exomem-hosted/cloud-oauth";

// fetch-cloud-originals-with-a-ticket: the wire contract that the gateway's tests and the
// cell's tests both load, copied at contracts/. Its key pair is for tests only: anyone can make it.
export const DOWNLOAD_TICKET_CONTRACT = JSON.parse(
  readFileSync(resolve(process.cwd(), "contracts/cloud-download-ticket-v1.json"), "utf8")
) as {
  key_header: string;
  key_label: string;
  ticket_prefix: string;
  payload_fields: string[];
  lifetime_seconds: number;
  max_ticket_chars: number;
  test_key_pair: { private_key_text: string; public_key_hex: string };
  example: {
    signed_at: number;
    resource: string;
    payload: string;
    key_hex: string;
    header_value: string;
    path: string;
    fetch_url: string;
    mac_hex: string;
    fetch_ticket: string;
  };
};

const { example, test_key_pair: pair } = DOWNLOAD_TICKET_CONTRACT;
const base64url = (hex: string) => Buffer.from(hex, "hex").toString("base64url");

export const EXAMPLE_SIGNING_KEY = createPrivateKey({
  format: "jwk",
  key: {
    kty: "OKP",
    crv: "Ed25519",
    d: createHash("sha256").update(pair.private_key_text, "utf8").digest("base64url"),
    x: base64url(pair.public_key_hex),
  },
});

const payload = JSON.parse(example.payload) as {
  tenant_id: string;
  cell_id: string;
  grant_id: string;
  family_id: string;
  exp: number;
};
export const EXAMPLE_EXPIRES_AT = payload.exp;

/** The login that the example's payload names: an agent's, so a third-party client's. */
export const EXAMPLE_LOGIN: ActiveCloudOAuthLogin = {
  familyId: payload.family_id,
  grantId: payload.grant_id,
  userId: "3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a",
  tenantId: payload.tenant_id,
  clientId: "https://client.example.test/oauth/metadata.json",
  resource: example.resource,
  cellId: payload.cell_id,
  cellNamespace: null,
  cellDesiredState: "running",
  client: {
    clientName: null,
    admissionMode: "cimd",
    platform: "claude",
    cimdHost: "claude.ai",
    clientContext: "conversation",
    redirectUris: ["https://client.example.test/callback"],
  },
  firstParty: false,
  reset: null,
};

/** A gateway that holds the example's signing key and has uploads on for the example's cell. */
export const EXAMPLE_CONFIG: ExomemCloudConfig = {
  mcpUrl: example.resource,
  acceptedResources: [example.resource],
  mcpPath: "/api/exomem/cloud/mcp/v1",
  cellTokenKey: Buffer.alloc(32, 7),
  artifactSigningKey: EXAMPLE_SIGNING_KEY,
  uploadCells: new Set([payload.cell_id]),
};
