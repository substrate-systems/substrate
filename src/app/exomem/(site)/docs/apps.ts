import type { AppFamily } from "@/components/exomem/AppMark";
import { CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";

/** The section that connects each app; Docs shows the one for the chosen app. */
export const CONNECT = {
  claude: "connect-claude",
  claudeCode: "connect-claude-code",
  chatgpt: "connect-chatgpt",
  another: "connect-another-app",
} as const;

/** The apps to choose from; the first one is chosen to begin with. */
export const DOCS_APPS: readonly { section: string; mark: AppFamily | "another"; name: string }[] =
  [
    { section: CONNECT.claude, mark: "claude-ai", name: CLIENT_FAMILY_NAMES["claude-ai"] },
    { section: CONNECT.claudeCode, mark: "claude-code", name: CLIENT_FAMILY_NAMES["claude-code"] },
    {
      section: CONNECT.chatgpt,
      mark: "chatgpt",
      name: `${CLIENT_FAMILY_NAMES.chatgpt} and ${CLIENT_FAMILY_NAMES.codex}`,
    },
    { section: CONNECT.another, mark: "another", name: "Another app" },
  ];
