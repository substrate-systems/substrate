import { CLIENT_FAMILY_GLYPHS, CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";
import styles from "./AppMark.module.css";

export type AppFamily = "claude-ai" | "chatgpt" | "claude-code";

/**
 * An app's own sign beside its name. It is a letter and not the vendor's logo: the public brand
 * rules of OpenAI and Anthropic ask for their permission before a site shows one. An app without a
 * name gets "AI", and so does each app in a chat: its name stands beside it, and the letter would
 * read as a logo that failed to load. Where apps stand side by side, the letters tell them apart.
 */
export function AppMark({
  app,
  inChat = false,
  className = "",
}: {
  app: AppFamily | "another";
  inChat?: boolean;
  className?: string;
}) {
  const named = app !== "another";
  const lettered = named && !inChat;
  return (
    <span
      className={`${styles.mark} ${lettered ? "" : styles.plain} ${className}`}
      title={named ? CLIENT_FAMILY_NAMES[app] : undefined}
      aria-hidden="true"
    >
      {lettered ? CLIENT_FAMILY_GLYPHS[app] : "AI"}
    </span>
  );
}
