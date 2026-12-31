/**
 * How Exomem names an OAuth client. Safe for browser bundles: no server imports.
 */

/**
 * The product name for each client platform. `client_platform` is a closed set
 * fixed by its CHECK constraint (migrations 0034 and 0048), so a name per value
 * is code, not data.
 */
export const CLIENT_PLATFORM_NAMES = { claude: "Claude", openai: "ChatGPT" } as const;

/** The published ChatGPT listing; ZIP releases remain a separate workspace install path. */
export const CLIENT_PLATFORM_LISTING_URLS = {
  openai: "https://chatgpt.com/plugins/plugin_asdk_app_6abe2a682100819192eac21debffc1d4",
} as const;

/**
 * Where each platform's users manage connectors, as the vendor's own help pages link it.
 * `EXOMEM_CONNECTOR_SETTINGS_URLS` replaces either when a vendor moves its page.
 */
export const CLIENT_PLATFORM_SETTINGS_URLS = {
  claude: "https://claude.ai/customize/connectors",
  openai: "https://chatgpt.com/plugins",
} as const satisfies Record<keyof typeof CLIENT_PLATFORM_NAMES, string>;

/** What a person types in Claude Code to add the plugin, and then to sign in. */
export const CLAUDE_CODE_PLUGIN_LINES = [
  "/plugin marketplace add substrate-systems/evermatter-plugins",
  "/plugin install evermatter@evermatter",
  "/mcp",
] as const;

// The approved letter glyphs map to the schema's closed client_platform set.
export const CLIENT_PLATFORM_GLYPHS = { claude: "C", openai: "G" } as const;

// The cell protocol fixes these content-free activity families.
export const CLIENT_FAMILY_NAMES = {
  "claude-ai": CLIENT_PLATFORM_NAMES.claude,
  chatgpt: CLIENT_PLATFORM_NAMES.openai,
  "claude-code": "Claude Code",
  codex: "Codex",
  other: "Your app",
} as const;
export const CLIENT_FAMILY_GLYPHS = {
  "claude-ai": "C",
  chatgpt: "G",
  "claude-code": ">_",
  codex: ">_",
  other: "+",
} as const;

export type ClientPlatform = keyof typeof CLIENT_PLATFORM_NAMES;

export function clientPlatformName(platform: string | null): string | null {
  return platform !== null && Object.hasOwn(CLIENT_PLATFORM_NAMES, platform)
    ? CLIENT_PLATFORM_NAMES[platform as ClientPlatform]
    : null;
}

/**
 * Where a display name came from:
 * - `operator`: the operator registered the client and named it;
 * - `platform`: the product name of the client's platform;
 * - `client_metadata`: the name the client gives itself, which anyone can choose;
 * - `redirect_host`: the host the client's authorization codes are sent to;
 * - `redirect_scheme`: the private-use scheme that a client on this computer receives its codes
 *   under. Any app can register any scheme, so it is the app's own claim.
 */
export type OAuthClientDisplayNameSource =
  | "operator"
  | "platform"
  | "client_metadata"
  | "redirect_host"
  | "redirect_scheme";

/**
 * Whether the name is the client's own claim, which whoever runs it can
 * choose, so the consent page and Home label it and show where its codes go.
 * A name Exomem vouches for (operator, platform) and a redirect-host fallback
 * are no claim, so they get no label. A private-use scheme is a claim: nothing
 * stops another app on the computer from using the scheme of the one it imitates.
 */
export function displayNameClaimedByApp(source: OAuthClientDisplayNameSource): boolean {
  return source === "client_metadata" || source === "redirect_scheme";
}
