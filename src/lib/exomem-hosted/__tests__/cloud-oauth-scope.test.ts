import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveCloudAuthorizationScope } from "@/lib/exomem-hosted/cloud-oauth";

// Catches a connection authorized before the Evermatter scope names being refused, or a
// one-scope request slipping through, in the real resolver rather than a test copy.
describe("resolveCloudAuthorizationScope", () => {
  it("gives an omitted scope both Evermatter scopes", () => {
    assert.equal(resolveCloudAuthorizationScope("  "), "evermatter.read evermatter.write");
  });

  it("accepts both scopes in either spelling, and mixed", () => {
    assert.equal(resolveCloudAuthorizationScope("exomem.read exomem.write"), "exomem.read exomem.write");
    assert.equal(
      resolveCloudAuthorizationScope("evermatter.read evermatter.write offline_access"),
      "evermatter.read evermatter.write offline_access",
    );
    assert.equal(resolveCloudAuthorizationScope("exomem.read evermatter.write"), "exomem.read evermatter.write");
  });

  it("refuses a request that names only one of the two", () => {
    assert.equal(resolveCloudAuthorizationScope("evermatter.read"), null);
    assert.equal(resolveCloudAuthorizationScope("exomem.write offline_access"), null);
  });
});
