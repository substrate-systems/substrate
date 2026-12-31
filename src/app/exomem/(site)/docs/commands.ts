/**
 * What Docs gives to copy. Each app has one text, so that a person copies once. The plugin commands
 * read the `main` branch and not a release tag: this site does not know the newest release, and a
 * tag written here would go out of date with the next one.
 */
const REPOSITORY = "substrate-systems/evermatter";
const GENERATED = "plugins/cloud/generated";
const SCRIPTS = `https://raw.githubusercontent.com/${REPOSITORY}/main/scripts`;
/** Where the Antigravity app and its CLI both keep plugins. Unpacking makes the folder. */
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
    // The plugin needs Python 3 anyway; "unzip" is not on every Linux.
    `python3 -m zipfile -e /tmp/evermatter.zip ${ANTIGRAVITY_FOLDER}`
  ),
  grokBuild: inTurn(
    `grok plugin install "${REPOSITORY}@main#${GENERATED}/grok" --trust`,
    "grok mcp login evermatter"
  ),
  ownLinux: `curl -fsSL ${SCRIPTS}/install.sh | sh`,
  ownWindows: `irm ${SCRIPTS}/install.ps1 | iex`,
} as const;

/**
 * For a person who added the plugin's marketplace before, from another place or another version:
 * the command to copy then ends in an error until the old entry is gone.
 */
export const REMOVE_MARKETPLACE = {
  claudeCode: "claude plugin marketplace remove evermatter",
  codex: "codex plugin marketplace remove evermatter",
} as const;

/** What a person says to the app to see that the connection works. */
export const CHECK_SENTENCE =
  "Use Evermatter to save a note that says my connection works, then read it back to me.";
