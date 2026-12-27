"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { ThemeToggle } from "@/components/exomem/ThemeToggle";
import { Wordmark } from "@/components/exomem/Wordmark";
import { productHref } from "@/lib/exomem/product-href";
import base from "./base.module.css";
import { continueFrom } from "./continue-from";
import styles from "./Header.module.css";
import { LandingAccountLink } from "./LandingSession";

const SECTIONS = [
  { id: "does", label: "What it does" },
  { id: "start", label: "Start" },
  { id: "yours", label: "Your data" },
];

/** The fade of the menu as it closes (Header.module.css). */
const CLOSING_MS = 170;

export function Header({
  ref: header,
  page,
  bare,
}: {
  ref: RefObject<HTMLElement | null>;
  /** The page that it stands over, or null for the landing. */
  page: string | null;
  /** Over the steps of sign-in it has the logo and the theme alone. */
  bare: boolean;
}) {
  const menuButton = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<"closed" | "open" | "closing">("closed");
  const open = menu === "open";
  const [over, setOver] = useState(page);
  if (over !== page) {
    // Back and Forward change the page under an open menu.
    setOver(page);
    if (open) setMenu("closed");
  }

  function close() {
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    setMenu((now) => (now === "open" && !still ? "closing" : "closed"));
  }

  useEffect(() => {
    if (menu !== "closing") return;
    const gone = window.setTimeout(() => setMenu("closed"), CLOSING_MS);
    return () => window.clearTimeout(gone);
  }, [menu]);

  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (!header.current!.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.activeElement?.closest("#landing-nav")) menuButton.current!.focus();
      close();
    };
    document.addEventListener("click", away);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", away);
      document.removeEventListener("keydown", escape);
    };
  }, [open, header]);

  function go(event: MouseEvent, id: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    close();
    void jumpTo(document.getElementById(id)!);
  }

  return (
    <header ref={header} className={`${styles.header} ${bare ? styles.bare : ""}`}>
      <div className={`${base.width} ${styles.row}`}>
        <Link
          href={productHref("/exomem")}
          className={styles.logo}
          onClick={close}
          data-field-header
        >
          <Wordmark />
        </Link>
        <nav
          id="landing-nav"
          className={styles.nav}
          aria-label="Evermatter"
          data-menu={menu}
          inert={menu === "closing"}
        >
          {SECTIONS.map(({ id, label }) =>
            page ? (
              <Link key={id} href={productHref(`/exomem#${id}`)} onClick={close}>
                {label}
              </Link>
            ) : (
              <a key={id} href={`#${id}`} onClick={(event) => go(event, id)}>
                {label}
              </a>
            )
          )}
          <Link
            href={productHref("/exomem/docs")}
            aria-current={page === "docs" ? "page" : undefined}
            onClick={close}
          >
            Docs
          </Link>
        </nav>
        <div className={styles.theme} data-field-header>
          <ThemeToggle align="end" turn />
        </div>
        <LandingAccountLink className={styles.account} onClick={close} />
        <button
          ref={menuButton}
          type="button"
          className={styles.menu}
          aria-label="Menu"
          aria-expanded={open}
          aria-controls="landing-nav"
          onClick={() => (open ? close() : setMenu("open"))}
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M3.5 7h13M3.5 13h13" />
          </svg>
        </button>
      </div>
    </header>
  );
}

/** Goes to a section. On a phone a long way is a short fade instead of a race past every drawing. */
async function jumpTo(section: HTMLElement) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const phone = matchMedia("(max-width: 699px)").matches;
  const main = section.closest("main")!;
  const far = Math.abs(section.getBoundingClientRect().top) >= innerHeight * 1.6;
  if (still || !phone || !far) {
    section.scrollIntoView({ behavior: still ? "auto" : "smooth" });
  } else {
    const fade = main.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 140,
      fill: "forwards",
    });
    await fade.finished;
    section.scrollIntoView({ behavior: "instant" });
    fade.cancel();
    main.animate(
      [
        { opacity: 0, transform: "translateY(14px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 420, easing: "cubic-bezier(.2,.7,.2,1)" }
    );
  }
  continueFrom(section);
}
