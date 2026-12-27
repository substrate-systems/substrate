import { CLIENT_FAMILY_GLYPHS, CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";
import styles from "./AppMark.module.css";

export type AppFamily = "claude-ai" | "chatgpt" | "claude-code";

/**
 * An app's own sign beside its name. It is a letter and not the vendor's logo: the public brand
 * rules of OpenAI and Anthropic ask for their permission before a site shows one. An app without a
 * name gets "AI".
 */
export function AppMark({
  app,
  className = "",
}: {
  app: AppFamily | "another";
  className?: string;
}) {
  const named = app !== "another";
  return (
    <span
      className={`${styles.mark} ${named ? "" : styles.plain} ${className}`}
      title={named ? CLIENT_FAMILY_NAMES[app] : undefined}
      aria-hidden="true"
    >
      {named ? CLIENT_FAMILY_GLYPHS[app] : "AI"}
    </span>
  );
}
