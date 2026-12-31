/**
 * What Docs gives to copy. Each app has one text, so that a person copies once. The plugin commands
 * read the `main` branch and not a release tag, so that they stay right here when a new release
 * comes out.
 */
const REPOSITORY = "substrate-systems/evermatter";
const GENERATED = "plugins/cloud/generated";
const SCRIPTS = `https://raw.githubusercontent.com/${REPOSITORY}/main/scripts`;
/** Where the Antigravity app and its CLI both keep plugins. */
const ANTIGRAVITY_FOLDER = "~/.gemini/config/plugins/evermatter";

/**
 * Commands that run one after the other. They stand on one line: Claude Code's installer reads the
 * terminal while it works, and would swallow lines that a paste put after it. The join is ";" and
 * not "&&", which the PowerShell that comes with Windows refuses.
 */
export const THEN = "; ";
const inTurn = (...each: string[]) => each.join(THEN);

export const COMMANDS = {
  claudeCode: inTurn(
    "claude plugin marketplace add substrate-systems/evermatter-plugins",
    "claude plugin install evermatter@evermatter",
    "claude mcp login plugin:evermatter:evermatter"
  ),
  codex: inTurn(
    // Only these two folders: the whole repository is a very large download.
    `codex plugin marketplace add ${REPOSITORY} --ref main --sparse .agents/plugins --sparse ${GENERATED}/codex-hooks`,
    "codex plugin add evermatter@evermatter",
    "codex mcp login evermatter"
  ),
  antigravity: inTurn(
    `curl -fsSL https://github.com/${REPOSITORY}/releases/latest/download/evermatter-antigravity.zip -o /tmp/evermatter.zip`,
    `mkdir -p ${ANTIGRAVITY_FOLDER}`,
    `unzip -qo /tmp/evermatter.zip -d ${ANTIGRAVITY_FOLDER}`
  ),
  grokBuild: inTurn(
    `grok plugin install "${REPOSITORY}@main#${GENERATED}/grok" --trust`,
    "grok mcp login evermatter"
  ),
  ownLinux: `curl -fsSL ${SCRIPTS}/install.sh | sh`,
  ownWindows: `irm ${SCRIPTS}/install.ps1 | iex`,
} as const;

/** What a person says to the app to see that the connection works. */
export const CHECK_SENTENCE =
  "Use Evermatter to save a note that says my connection works, then read it back to me.";
