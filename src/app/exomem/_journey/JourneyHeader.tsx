import phone from "@/components/exomem/phone.module.css";
import { ThemeToggle } from "@/components/exomem/ThemeToggle";
import { Wordmark } from "@/components/exomem/Wordmark";
import { productHref } from "@/lib/exomem/product-href";
import landing from "../landing/Header.module.css";
import { wordmarkCopy } from "./copy";
import styles from "./journey.module.css";

/** The landing's header without its menu: the wordmark, the account, and the theme control. */
export function JourneyHeader({
  signedIn,
  email,
  mainPage = productHref("/exomem"),
}: {
  signedIn: boolean;
  email?: string | null;
  mainPage?: string;
}) {
  return (
    <header className={`${landing.header} ${landing.row} ${styles.header}`}>
      {/* Signed in, the wordmark goes to Home; signed out, to the landing. */}
      <a
        className={`${landing.logo} ${phone.hitArea}`}
        href={signedIn ? productHref("/exomem/home") : mainPage}
        aria-label={signedIn ? wordmarkCopy.home : wordmarkCopy.landing}
        data-field-header
      >
        <Wordmark />
      </a>
      {email ? (
        <span className={styles.email} data-field-header>
          {email}
        </span>
      ) : null}
      <span className={landing.theme} data-field-header>
        <ThemeToggle align="end" turn />
      </span>
    </header>
  );
}
