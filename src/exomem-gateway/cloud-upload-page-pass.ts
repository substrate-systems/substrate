/**
 * The pass that lets the gateway find the cell of an upload link (take-a-file-by-link D1). The
 * gateway makes it for a login, the cell puts it into the links that it makes, and only the gateway
 * can read it. It is encrypted, so the holder of a link learns no id from it.
 *
 * Like a download ticket it only points to a login, which the caller must still resolve and compare
 * with `uploadPagePassNames`. Never log a pass: whoever holds it can spend it with a link's secret.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  sign,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import contract from "../../contracts/upload-page-v1.json";
import type { ActiveCloudOAuthLogin } from "../lib/exomem-hosted/cloud-oauth";
import { cloudOAuthOrigin } from "./cloud-origin";

// The same key signs JWTs, whose signing input is base64url text, and download tickets, under a
// label of their own. So nothing else that it signs begins with this label.
const PASS_LABEL = Buffer.from("evermatter-upload-page-pass:v1\0");
/** The cell reads this one spelling only. */
export const UPLOAD_PAGE_PASS_HEADER = contract.pass_header;
/** The contract's least life and five minutes, so a pass that waits in a slow call still lasts. */
const PASS_SECONDS = contract.times_seconds.pass_at_least + 5 * 60;
const CIPHER = "aes-256-gcm";
const NONCE_BYTES = 12;
const END_BYTES = 4;
const ID_BYTES = 16;
const ORIGIN_BYTES = 16;
const TAG_BYTES = 16;
const SEALED_BYTES = END_BYTES + 2 * ID_BYTES + ORIGIN_BYTES;
const PASS_SHAPE = new RegExp(`^[0-9a-f]{${2 * (NONCE_BYTES + SEALED_BYTES + TAG_BYTES)}}$`);

export type UploadPagePass = Readonly<{ grantId: string; familyId: string; origin: Buffer }>;

/** An Ed25519 signature is deterministic, so the gateway makes this key again and stores nothing. */
function passKey(key: KeyObject): Buffer {
  return createHash("sha256")
    .update(sign(null, PASS_LABEL, key))
    .digest();
}

function originDigest(login: ActiveCloudOAuthLogin): Buffer {
  const { tenant_id, cell_id, client_id, grant_id, family_id, resource } = cloudOAuthOrigin(login);
  return createHash("sha256")
    .update(JSON.stringify([tenant_id, cell_id, client_id, grant_id, family_id, resource]))
    .digest()
    .subarray(0, ORIGIN_BYTES);
}

function idBytes(id: string): Buffer {
  return Buffer.from(id.replaceAll("-", ""), "hex");
}

function idText(bytes: Buffer): string {
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** A fresh pass for one login. */
export function makeUploadPagePass(
  login: ActiveCloudOAuthLogin,
  key: KeyObject,
  now = nowSeconds()
): string {
  const end = Buffer.alloc(END_BYTES);
  end.writeUInt32BE(now + PASS_SECONDS);
  const origin = originDigest(login); // refuses a login whose ids have another form
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, passKey(key), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(PASS_LABEL);
  const sealed = Buffer.concat([
    cipher.update(Buffer.concat([end, idBytes(login.grantId), idBytes(login.familyId), origin])),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("hex");
}

/** What a genuine pass that has not ended names; otherwise null, with no hint of what is wrong. */
export function openUploadPagePass(
  pass: string,
  key: KeyObject,
  now = nowSeconds()
): UploadPagePass | null {
  if (!PASS_SHAPE.test(pass)) return null;
  const bytes = Buffer.from(pass, "hex");
  const decipher = createDecipheriv(CIPHER, passKey(key), bytes.subarray(0, NONCE_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(PASS_LABEL);
  decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
  let opened: Buffer;
  try {
    opened = Buffer.concat([
      decipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    return null;
  }
  if (opened.readUInt32BE(0) <= now) return null;
  const family = END_BYTES + ID_BYTES;
  const origin = family + ID_BYTES;
  return {
    grantId: idText(opened.subarray(END_BYTES, family)),
    familyId: idText(opened.subarray(family, origin)),
    origin: opened.subarray(origin),
  };
}

/** What limits and places count a genuine pass by. The pass itself is never a key. */
export function uploadPagePassDigest(pass: string): string {
  return createHash("sha256").update(pass).digest("hex");
}

/** Whether the login is the one that the pass was made for, with the same cell, app and resource. */
export function uploadPagePassNames(pass: UploadPagePass, login: ActiveCloudOAuthLogin): boolean {
  return timingSafeEqual(pass.origin, originDigest(login));
}
