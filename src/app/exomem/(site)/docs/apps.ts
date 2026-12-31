import { APP_NAMES, type AppFamily } from "@/components/exomem/app-names";

/** The section that connects each app; Docs shows the one for the chosen app. */
export const CONNECT = {
  claude: "connect-claude",
  claudeCode: "connect-claude-code",
  chatgpt: "connect-chatgpt",
  codex: "connect-codex",
  antigravity: "connect-antigravity",
  grokBuild: "connect-grok-build",
  another: "connect-another-app",
} as const;

/** The apps to choose from; the first one is chosen to begin with. */
export const DOCS_APPS: readonly { section: string; mark: AppFamily | "another"; name: string }[] =
  [
    { section: CONNECT.claude, mark: "claude-ai", name: APP_NAMES["claude-ai"] },
    { section: CONNECT.claudeCode, mark: "claude-code", name: APP_NAMES["claude-code"] },
    { section: CONNECT.chatgpt, mark: "chatgpt", name: APP_NAMES.chatgpt },
    { section: CONNECT.codex, mark: "codex", name: APP_NAMES.codex },
    { section: CONNECT.antigravity, mark: "antigravity", name: APP_NAMES.antigravity },
    { section: CONNECT.grokBuild, mark: "grok-build", name: APP_NAMES["grok-build"] },
    { section: CONNECT.another, mark: "another", name: "Another app" },
  ];
