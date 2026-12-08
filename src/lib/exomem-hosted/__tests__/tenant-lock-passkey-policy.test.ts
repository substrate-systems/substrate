import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { browserFamily, passkeyEnrolmentVerdict } from "../tenant-lock-passkey-policy";
import { tenantLockPasskeyPolicy } from "../tenant-lock-config";

const emptyPolicy = { tested: [], deny: [] };
const aaguid = "11111111-1111-4111-8111-111111111111";

describe("tenant lock passkey policy", () => {
  it("denies a cross-platform passkey whose transports include hybrid", () => {
    assert.deepEqual(
      passkeyEnrolmentVerdict(
        { aaguid, attachment: "cross-platform", transports: ["hybrid", "internal"] },
        "chrome",
        emptyPolicy
      ).verdict,
      "denied"
    );
  });

  it("denies a cross-platform passkey with no usb, nfc or ble transport", () => {
    assert.equal(
      passkeyEnrolmentVerdict(
        { aaguid, attachment: "cross-platform", transports: ["internal"] },
        "chrome",
        emptyPolicy
      ).verdict,
      "denied"
    );
  });

  it("accepts a platform passkey with hybrid into the untested warning", () => {
    assert.deepEqual(
      passkeyEnrolmentVerdict(
        { aaguid, attachment: "platform", transports: ["hybrid", "internal"] },
        "chrome",
        emptyPolicy
      ),
      { verdict: "untested" }
    );
  });

  it("accepts an untested usb security key with the warning", () => {
    assert.deepEqual(
      passkeyEnrolmentVerdict(
        { aaguid, attachment: "cross-platform", transports: ["usb"] },
        "chrome",
        emptyPolicy
      ),
      { verdict: "untested" }
    );
  });

  it("marks a tested AAGUID and browser ok, and another browser untested", () => {
    const policy = {
      tested: [
        {
          aaguid: aaguid.toUpperCase(),
          provider: "Provider",
          securityKey: false,
          browsers: ["Chrome"],
        },
      ],
      deny: [],
    };
    const passkey = { aaguid, attachment: "platform", transports: ["internal"] };
    assert.deepEqual(passkeyEnrolmentVerdict(passkey, "chrome", policy), { verdict: "ok" });
    assert.deepEqual(passkeyEnrolmentVerdict(passkey, "firefox", policy), {
      verdict: "untested",
    });
  });

  it("applies a configured AAGUID deny entry", () => {
    const verdict = passkeyEnrolmentVerdict(
      { aaguid, attachment: "platform", transports: ["internal"] },
      "chrome",
      { tested: [], deny: [{ aaguid, reason: "Known bad." }] }
    );
    assert.deepEqual(verdict, { verdict: "denied", reason: "Known bad." });
  });

  it("keeps the built-in deny list when the configuration has its own deny entries", () => {
    const verdict = passkeyEnrolmentVerdict(
      { aaguid, attachment: "cross-platform", transports: ["hybrid"] },
      "chrome",
      { tested: [], deny: [{ browser: "firefox", reason: "No Firefox." }] }
    );
    assert.equal(verdict.verdict, "denied");
    assert.match(verdict.verdict === "denied" ? verdict.reason : "", /QR code/);
  });

  it("does not match an attachment matcher when attachment is null", () => {
    assert.deepEqual(
      passkeyEnrolmentVerdict(
        { aaguid, attachment: null, transports: ["hybrid"] },
        "chrome",
        emptyPolicy
      ),
      { verdict: "untested" }
    );
  });
});

describe("tenant lock passkey policy configuration", () => {
  it("defaults to empty lists when unset or blank", () => {
    assert.deepEqual(tenantLockPasskeyPolicy({}), { tested: [], deny: [] });
    assert.deepEqual(tenantLockPasskeyPolicy({ EXOMEM_TENANT_LOCK_PASSKEY_POLICY: " " }), {
      tested: [],
      deny: [],
    });
  });

  it("rejects bad JSON", () => {
    assert.throws(() => tenantLockPasskeyPolicy({ EXOMEM_TENANT_LOCK_PASSKEY_POLICY: "{" }), {
      code: "CLOUD_CONFIGURATION_INVALID",
    });
  });

  it("rejects the all-zero AAGUID in a tested entry", () => {
    assert.throws(
      () =>
        tenantLockPasskeyPolicy({
          EXOMEM_TENANT_LOCK_PASSKEY_POLICY: JSON.stringify({
            tested: [
              {
                aaguid: "00000000-0000-0000-0000-000000000000",
                provider: "Unknown",
                securityKey: false,
                browsers: ["chrome"],
              },
            ],
            deny: [],
          }),
        }),
      { code: "CLOUD_CONFIGURATION_INVALID" }
    );
  });

  it("rejects a deny entry without a matcher", () => {
    assert.throws(
      () =>
        tenantLockPasskeyPolicy({
          EXOMEM_TENANT_LOCK_PASSKEY_POLICY: JSON.stringify({
            tested: [],
            deny: [{ reason: "No matcher." }],
          }),
        }),
      { code: "CLOUD_CONFIGURATION_INVALID" }
    );
  });

  it("parses a valid policy", () => {
    assert.deepEqual(
      tenantLockPasskeyPolicy({
        EXOMEM_TENANT_LOCK_PASSKEY_POLICY: JSON.stringify({
          tested: [{ aaguid, provider: "Provider", securityKey: true, browsers: ["safari"] }],
          deny: [{ browser: "firefox", reason: "Broken there." }],
        }),
      }),
      {
        tested: [{ aaguid, provider: "Provider", securityKey: true, browsers: ["safari"] }],
        deny: [{ browser: "firefox", reason: "Broken there." }],
      }
    );
  });
});

describe("browserFamily", () => {
  it("recognises Edge before Chrome", () => {
    assert.equal(
      browserFamily(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
      ),
      "edge"
    );
  });

  it("recognises Chrome, Firefox and Safari", () => {
    assert.equal(
      browserFamily(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
      ),
      "chrome"
    );
    assert.equal(
      browserFamily("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"),
      "firefox"
    );
    assert.equal(
      browserFamily(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15"
      ),
      "safari"
    );
  });
});
