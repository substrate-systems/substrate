import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  handleCloudDownloadRequest,
  handleCloudMcpRequest,
  handleCloudUploadRequest,
} from "../cloud-handler";
import { hasForbiddenGatewayHeaders } from "../forbidden-headers";
import { DOWNLOAD_TICKET_CONTRACT, EXAMPLE_CONFIG } from "./download-ticket-fixture";

describe("gateway forbidden headers", () => {
  it("rejects browser attempts to supply Cloudflare Access service credentials", () => {
    for (const name of ["CF-Access-Client-Id", "CF-Access-Client-Secret"]) {
      assert.equal(hasForbiddenGatewayHeaders(new Headers({ [name]: "browser-value" })), true);
    }
  });

  it("rejects release selectors in public headers and cookies without rejecting the bearer", () => {
    assert.equal(
      hasForbiddenGatewayHeaders(
        new Headers({ authorization: "Bearer opaque", "candidate-id": "candidate-b" })
      ),
      true
    );
    assert.equal(
      hasForbiddenGatewayHeaders(
        new Headers({ authorization: "Bearer opaque", "source-release": "0.35.0" })
      ),
      true
    );
    assert.equal(
      hasForbiddenGatewayHeaders(new Headers({ cookie: "session=safe; assignment_generation=7" })),
      true
    );
    assert.equal(
      hasForbiddenGatewayHeaders(
        new Headers({ cookie: `session=safe; contractDigest=${"a".repeat(64)}` })
      ),
      true
    );
    assert.equal(
      hasForbiddenGatewayHeaders(
        new Headers({ authorization: "Bearer opaque", cookie: "session=safe" })
      ),
      false
    );
  });

  it("rejects the internal headers under the Evermatter spelling too", () => {
    assert.equal(
      hasForbiddenGatewayHeaders(new Headers({ "x-evermatter-app-id": "forged" })),
      true
    );
    // The double-submit header is the one a caller may send, under either spelling.
    assert.equal(
      hasForbiddenGatewayHeaders(new Headers({ "x-evermatter-csrf": "token" })),
      false
    );
  });

  it("refuses a caller's download ticket key on every route, before any lookup or cell", async () => {
    const { key_header, example } = DOWNLOAD_TICKET_CONTRACT;
    const never = (what: string) => async () => assert.fail(`${what} was reached`);
    const dependencies = {
      config: EXAMPLE_CONFIG,
      findAccessToken: never("the token lookup"),
      findServiceCredential: never("the service credential lookup"),
      findLogin: never("the login lookup"),
      takeRateLimit: never("the rate limit"),
      fetchCell: never("a cell"),
    };
    const routes = [
      [handleCloudMcpRequest, "POST", EXAMPLE_CONFIG.mcpPath],
      [handleCloudUploadRequest, "POST", "/upload"],
      [handleCloudDownloadRequest, "GET", "/download?path=a.txt"],
    ] as const;
    for (const name of [key_header, key_header.replace("x-evermatter-", "x-exomem-")]) {
      for (const [handle, method, path] of routes) {
        const response = await handle(
          new Request(`http://gateway.invalid${path}`, {
            method,
            headers: {
              authorization: `Bearer ${example.fetch_ticket}`,
              [name]: example.header_value,
            },
          }),
          dependencies
        );
        assert.equal(response.status, 400, `${name} on ${path}`);
        assert.deepEqual(await response.json(), { error: "HOSTED_SELECTOR_REJECTED" });
      }
    }
  });
});
