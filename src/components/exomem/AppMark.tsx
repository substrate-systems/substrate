import styles from "./AppMark.module.css";
import { APP_GLYPHS, APP_NAMES, type AppFamily } from "./app-names";

/**
 * An app's own sign beside its name. It is a letter and not the vendor's logo: the public brand
 * rules of OpenAI and Anthropic ask for their permission before a site shows one. An app without a
 * name gets "AI", and so does each app in a chat, where a lone letter reads as a logo that failed
 * to load. Where apps stand side by side, the letters tell them apart.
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
      title={named ? APP_NAMES[app] : undefined}
      aria-hidden="true"
    >
      {lettered ? APP_GLYPHS[app] : "AI"}
    </span>
  );
}
