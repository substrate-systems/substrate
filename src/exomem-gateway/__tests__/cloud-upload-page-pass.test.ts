import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it, mock } from "node:test";
import contract from "../../../contracts/upload-page-v1.json";
import { uploadPagePassOffered } from "../../lib/exomem-hosted/cloud-config";
import type { ActiveCloudOAuthLogin } from "../../lib/exomem-hosted/cloud-oauth";
import {
  makeUploadPagePass,
  openUploadPagePass,
  uploadPagePassNames,
} from "../cloud-upload-page-pass";
import { adoptSettingAliases } from "../env-aliases";
import { EXAMPLE_LOGIN as LOGIN } from "./download-ticket-fixture";

const KEY = generateKeyPairSync("ed25519").privateKey;
const NOW = 1_800_000_000;
const LIFE = 8_700;
// As a deployment sets it, and as the gateway reads it after its start.
const SETTING = "EVERMATTER_CLOUD_UPLOAD_PAGE_PASS";
const VARIABLE = "EXOMEM_CLOUD_UPLOAD_PAGE_PASS";

describe("the pass of an upload link", () => {
  it("opens for the gateway that made it and names its login", () => {
    const pass = makeUploadPagePass(LOGIN, KEY, NOW);
    const opened = openUploadPagePass(pass, KEY, NOW);

    assert.ok(opened);
    assert.equal(opened.grantId, LOGIN.grantId);
    assert.equal(opened.familyId, LOGIN.familyId);
    assert.ok(uploadPagePassNames(opened, LOGIN));
  });

  it("has the contract's form, shows no id and is never the same twice", () => {
    const pass = makeUploadPagePass(LOGIN, KEY, NOW);

    assert.match(pass, /^[0-9a-f]{160}$/);
    for (const id of [LOGIN.grantId, LOGIN.familyId, LOGIN.tenantId])
      assert.ok(!pass.includes(id.replaceAll("-", "")));
    assert.ok(!pass.includes(Buffer.from(LOGIN.cellId).toString("hex")));
    assert.notEqual(pass, makeUploadPagePass(LOGIN, KEY, NOW));
  });

  it("ends 8,700 seconds after it was made, which is above the contract's least", () => {
    const pass = makeUploadPagePass(LOGIN, KEY, NOW);

    assert.ok(LIFE >= contract.times_seconds.pass_at_least);
    assert.ok(openUploadPagePass(pass, KEY, NOW + LIFE - 1));
    assert.equal(openUploadPagePass(pass, KEY, NOW + LIFE), null);
  });

  it("does not open when any one of its bytes was changed", () => {
    const pass = makeUploadPagePass(LOGIN, KEY, NOW);

    for (let index = 0; index < pass.length / 2; index += 1) {
      const bytes = Buffer.from(pass, "hex");
      bytes[index] ^= 1;
      assert.equal(openUploadPagePass(bytes.toString("hex"), KEY, NOW), null, `byte ${index}`);
    }
  });

  it("does not open with another key", () => {
    const pass = makeUploadPagePass(LOGIN, KEY, NOW);

    assert.equal(openUploadPagePass(pass, generateKeyPairSync("ed25519").privateKey, NOW), null);
  });

  it("refuses every other form without an error", () => {
    const pass = makeUploadPagePass(LOGIN, KEY, NOW);

    for (const other of ["", "0", pass.slice(2), `${pass}00`, pass.toUpperCase(), `${pass}\n`])
      assert.equal(openUploadPagePass(other, KEY, NOW), null);
  });

  it("names no login with another origin, such as a memory that moved to another cell", () => {
    const opened = openUploadPagePass(makeUploadPagePass(LOGIN, KEY, NOW), KEY, NOW);
    assert.ok(opened);
    const other = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const changes: Partial<ActiveCloudOAuthLogin>[] = [
      { cellId: "zzzzzzzzzzzzzzzz" },
      { tenantId: other },
      { clientId: "another-client" },
      { grantId: other },
      { familyId: other },
      { resource: "https://another.example.test/mcp/v1" },
    ];

    for (const change of changes)
      assert.equal(uploadPagePassNames(opened, { ...LOGIN, ...change }), false);
  });
});

describe("EVERMATTER_CLOUD_UPLOAD_PAGE_PASS", () => {
  const CELL = LOGIN.cellId;
  const offered = (value: string | undefined, cellId = CELL) => {
    const environment = { [SETTING]: value };
    adoptSettingAliases(environment);
    return uploadPagePassOffered(cellId, environment);
  };

  it("gives no cell a pass when it is absent, empty or off", () => {
    for (const value of [undefined, "", "  ", "off", "[]"]) assert.equal(offered(value), false);
  });

  it("gives a pass to the cells that it names, or to all of them", () => {
    const list = JSON.stringify([CELL]);

    assert.equal(offered(list), true);
    assert.equal(offered(list, "zzzzzzzzzzzzzzzz"), false);
    assert.equal(offered("all"), true);
    assert.equal(offered(" all\n"), true);
  });

  it("counts a value that it cannot read as off, and logs only the setting's name", (context) => {
    const warn = context.mock.method(console, "warn", () => undefined);
    const broken = ["ALL", "true", "[", `"${CELL}"`, `{"${CELL}":true}`, `["${CELL}","No-Cell"]`];

    for (const value of broken) assert.equal(offered(value), false, value);

    // The 1st, 2nd and 4th time: the gateway reads the setting on every request.
    assert.deepEqual(
      warn.mock.calls.map((call) => call.arguments),
      [1, 2, 4].map((count) => [
        { event: "exomem_cloud_upload_page_pass_invalid", variable: SETTING, count },
      ])
    );
  });

  it("does not decide whether a pass from before opens", () => {
    const pass = makeUploadPagePass(LOGIN, KEY, NOW);
    const before = process.env[VARIABLE];
    try {
      for (const value of ["off", "[]", "broken"]) {
        process.env[VARIABLE] = value;
        mock.method(console, "warn", () => undefined);
        assert.equal(uploadPagePassOffered(CELL), false);
        assert.ok(openUploadPagePass(pass, KEY, NOW));
      }
    } finally {
      mock.restoreAll();
      if (before === undefined) delete process.env[VARIABLE];
      else process.env[VARIABLE] = before;
    }
  });
});
