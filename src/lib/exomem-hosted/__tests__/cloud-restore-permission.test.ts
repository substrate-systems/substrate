import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  handleCloudRestorePermissionRequest,
  RESTORE_EXECUTOR_SIGNATURE_HEADER,
} from "../cloud-restore-permission";

const secret = randomBytes(32).toString("base64url");
const signingKey = generateKeyPairSync("ed25519").privateKey.export({
  format: "pem",
  type: "pkcs8",
});
const body = JSON.stringify({
  cell_id: "abcdefghijklmnop",
  operation_id: randomUUID(),
  writer_id: randomUUID(),
  fence_generation: 1,
  pod_uid: randomUUID(),
  account_uid: randomUUID(),
  process_nonce: randomUUID(),
  storage_binding_id: randomUUID(),
  physical_device_id: "device-fixture",
  fingerprint: { mount_id: "1", device_major: 8, device_minor: 1, inode: "2", read_only: false },
});
const sign = (text: string, key = secret) =>
  `v1=${createHmac("sha256", key).update(text).digest("hex")}`;
const call = (text: string, signature: string | null, env: Record<string, string>) =>
  handleCloudRestorePermissionRequest(
    new Request("https://app.example.test/api/exomem/cloud/restore-permissions", {
      method: "POST",
      headers: signature ? { [RESTORE_EXECUTOR_SIGNATURE_HEADER]: signature } : {},
      body: text,
    }),
    { env }
  );
const configured = {
  EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET: secret,
  EXOMEM_CLOUD_GRANT_SIGNING_KEY: signingKey.toString(),
};

test("a caller without the executor secret learns nothing and gets no signature", async () => {
  // The cell controller can reach this route but must not hold the executor secret.
  for (const [signature, env] of [
    [null, configured],
    ["v1=bad", configured],
    [sign(body, "another-secret-of-at-least-32-characters"), configured],
    [sign(body.replace("1", "2")), configured],
    [sign(body), {}],
    [sign(body), { ...configured, EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET: "short" }],
    // A secret copied with a BOM or a trailing newline is unconfigured, even when signed with itself.
    [
      sign(body, `\uFEFF${secret}`),
      { ...configured, EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET: `\uFEFF${secret}` },
    ],
    [
      sign(body, `${secret}\n`),
      { ...configured, EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET: `${secret}\n` },
    ],
  ] as const) {
    const response = await call(body, signature, env);
    assert.equal(response.status, 404);
    assert.equal(
      ((await response.json()) as { error: { code: string } }).error.code,
      "ALERT_ENDPOINT_NOT_FOUND"
    );
  }
});

test("an authenticated request with extra fields or no signing key signs nothing", async () => {
  const extra = JSON.stringify({ ...JSON.parse(body), tenant_id: randomUUID() });
  assert.equal((await call(extra, sign(extra), configured)).status, 400);
  const withoutKey = { EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET: secret };
  const response = await call(body, sign(body), withoutKey);
  assert.equal(response.status, 503);
  assert.equal(
    ((await response.json()) as { error: { code: string } }).error.code,
    "RESTORE_PERMISSION_UNAVAILABLE"
  );
});
