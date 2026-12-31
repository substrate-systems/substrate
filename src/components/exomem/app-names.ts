import { CLIENT_FAMILY_GLYPHS, CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";

/** The apps with a name on the public pages. The last two have no activity family in the service. */
export const APP_NAMES = {
  "claude-ai": CLIENT_FAMILY_NAMES["claude-ai"],
  chatgpt: CLIENT_FAMILY_NAMES.chatgpt,
  "claude-code": CLIENT_FAMILY_NAMES["claude-code"],
  codex: CLIENT_FAMILY_NAMES.codex,
  antigravity: "Antigravity",
  "grok-build": "Grok Build",
} as const;

export type AppFamily = keyof typeof APP_NAMES;

/** The letters that stand for an app beside its name. */
export const APP_GLYPHS: Record<AppFamily, string> = {
  "claude-ai": CLIENT_FAMILY_GLYPHS["claude-ai"],
  chatgpt: CLIENT_FAMILY_GLYPHS.chatgpt,
  "claude-code": CLIENT_FAMILY_GLYPHS["claude-code"],
  codex: CLIENT_FAMILY_GLYPHS.codex,
  // A coding agent has the same sign on every page, as on Home.
  antigravity: CLIENT_FAMILY_GLYPHS["claude-code"],
  "grok-build": CLIENT_FAMILY_GLYPHS["claude-code"],
};
