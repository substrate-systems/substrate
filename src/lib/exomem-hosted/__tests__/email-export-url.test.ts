import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { exportUrl } from "../email-outbox";

const before = process.env.EXOMEM_CLOUD_EXPORTS_ENABLED;
afterEach(() => {
  if (before === undefined) delete process.env.EXOMEM_CLOUD_EXPORTS_ENABLED;
  else process.env.EXOMEM_CLOUD_EXPORTS_ENABLED = before;
});

it("the export button of an email leads to the export, and there is none while it is off", () => {
  process.env.EXOMEM_CLOUD_EXPORTS_ENABLED = "true";
  assert.equal(
    exportUrl("https://substratesystems.io"),
    "https://substratesystems.io/exomem/home#your-data"
  );
  delete process.env.EXOMEM_CLOUD_EXPORTS_ENABLED;
  assert.equal(exportUrl("https://substratesystems.io"), null);
});
