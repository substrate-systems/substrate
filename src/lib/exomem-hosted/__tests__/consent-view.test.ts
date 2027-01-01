import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { connectorSettingsUrl, reviewerSignInOffered } from "../consent-view";

// "Connect after all" and setup's "Open" use this value. A wrong row is an "Open"
// that opens nothing, a local app sent to a web settings page, or an operator typo
// turned into a `javascript:` link.
const SETTINGS = JSON.stringify({ claude: "https://assistant.example.test/settings/connectors" });

const CASES: Array<{
  name: string;
  platform: string | null;
  loopback: boolean;
  setting: string | undefined;
  expected: { value: string | null; reason: string | null };
  /** An operator's typo stays visible in the log although the page keeps working. */
  logged?: true;
}> = [
  {
    name: "a web app on a configured platform links to its settings",
    platform: "claude",
    loopback: false,
    setting: SETTINGS,
    expected: { value: "https://assistant.example.test/settings/connectors", reason: null },
  },
  {
    name: "a local app has no settings page",
    platform: "claude",
    loopback: true,
    setting: SETTINGS,
    expected: { value: null, reason: "local_app" },
  },
  {
    name: "an app with no platform has no known settings page",
    platform: null,
    loopback: false,
    setting: SETTINGS,
    expected: { value: null, reason: "platform_unknown" },
  },
  {
    name: "an unset setting opens Claude's own connectors page",
    platform: "claude",
    loopback: false,
    setting: undefined,
    expected: { value: "https://claude.ai/customize/connectors", reason: null },
  },
  {
    name: "an unset setting opens ChatGPT's own plugins page",
    platform: "openai",
    loopback: false,
    setting: undefined,
    expected: { value: "https://chatgpt.com/plugins", reason: null },
  },
  {
    name: "a platform missing from the setting keeps its own page",
    platform: "openai",
    loopback: false,
    setting: SETTINGS,
    expected: { value: "https://chatgpt.com/plugins", reason: null },
  },
  {
    name: "a setting that is not JSON keeps the platform's own page",
    platform: "claude",
    loopback: false,
    setting: "claude=https://assistant.example.test",
    expected: { value: "https://claude.ai/customize/connectors", reason: null },
    logged: true,
  },
  {
    name: "an address that is not https is never linked",
    platform: "claude",
    loopback: false,
    setting: JSON.stringify({ claude: "javascript:alert(1)" }),
    expected: { value: "https://claude.ai/customize/connectors", reason: null },
    logged: true,
  },
];

describe("connectorSettingsUrl", () => {
  for (const { name, platform, loopback, setting, expected, logged } of CASES) {
    it(name, () => {
      const warn = console.warn;
      let warnings = 0;
      console.warn = () => (warnings += 1);
      try {
        assert.deepEqual(
          connectorSettingsUrl(platform, loopback, { EXOMEM_CONNECTOR_SETTINGS_URLS: setting }),
          expected
        );
        assert.equal(warnings, logged ? 1 : 0);
      } finally {
        console.warn = warn;
      }
    });
  }
});

// The reviewer sign-in signs a directory reviewer into the sample account. Offered
// with the switch off, or on a request for another resource, it would hand that
// account to whoever finds the link.
describe("reviewerSignInOffered", () => {
  it("offers the reviewer sign-in only with reviewer access on, for Exomem Cloud", () => {
    const cloud = "https://cloud.example.test/mcp/v1";
    const env = {
      EXOMEM_CLOUD_MCP_URL: cloud,
      EXOMEM_CLOUD_MCP_PATH: "/mcp/v1",
      EXOMEM_MARKETPLACE_REVIEWER_ACCESS_ENABLED: "true",
    };

    assert.equal(reviewerSignInOffered(cloud, env), true);
    assert.equal(
      reviewerSignInOffered(cloud, { ...env, EXOMEM_MARKETPLACE_REVIEWER_ACCESS_ENABLED: "false" }),
      false
    );
    assert.equal(reviewerSignInOffered("https://other.example.test/mcp", env), false);
  });
});
