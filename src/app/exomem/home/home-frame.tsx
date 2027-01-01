"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, type ComponentProps, type ReactNode } from "react";
import { ThemeToggle } from "@/components/exomem/ThemeToggle";
import { Wordmark } from "@/components/exomem/Wordmark";
import phone from "@/components/exomem/phone.module.css";
import { productHref } from "@/lib/exomem/product-href";
import { HomeMove } from "./home-move";
import styles from "./home-frame.module.css";
import web from "./home-web.module.css";

const PAGES = {
  overview: { path: "/exomem/home", title: "Home" },
  library: { path: "/exomem/home/library", title: "Library" },
  collections: { path: "/exomem/home/collections", title: "Collections" },
  plans: { path: "/exomem/home/plans", title: "Plans" },
  apps: { path: "/exomem/home/apps", title: "Apps" },
  settings: { path: "/exomem/home/settings", title: "Settings" },
} as const;

export type HomePage = keyof typeof PAGES;

/** The page of a folder's name. The address does not say it: it has a second form at the root. */
export function homePageOf(folder: string | null): HomePage {
  // One page of the memory is a part of Library.
  if (folder === "page") return "library";
  return folder && folder !== "overview" && Object.hasOwn(PAGES, folder)
    ? (folder as HomePage)
    : "overview";
}

export const homePageTitle = (page: HomePage): string => PAGES[page].title;

/** `at`: the part of the page to show, by its anchor. */
export const homePageHref = (page: HomePage, at?: string): string =>
  `${productHref(PAGES[page].path)}${at ? `#${at}` : ""}`;

/** Fetched ahead: a page of Home holds no data of its own, so it can open at once. */
export function HomeLink({
  to,
  at,
  ...rest
}: { to: HomePage; at?: string } & Omit<ComponentProps<typeof Link>, "href" | "prefetch">) {
  return <Link {...rest} href={homePageHref(to, at)} prefetch />;
}

export function PageIcon({ page }: { page: HomePage }) {
  return (
    <svg className={styles.icon} viewBox="0 0 24 24" aria-hidden="true">
      {page === "overview" && <path d="M3 11l9-8 9 8v10H3z" />}
      {page === "library" && <path d="M5 3.5h14v17H5zM8.5 8.5h7M8.5 12h7M8.5 15.5h4" />}
      {page === "collections" && <path d="M3.5 4.5h17v15h-17zM3.5 9.5h17M9 9.5v10" />}
      {page === "plans" && <path d="M4 4h16v16H4zM8.5 12l2.5 2.5 4.5-5" />}
      {page === "apps" && (
        <path d="M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z" />
      )}
      {page === "settings" && (
        <>
          <path d="M4 8h8M17 8h3M4 16h3M12 16h8" />
          <circle cx="14.5" cy="8" r="2.5" />
          <circle cx="9.5" cy="16" r="2.5" />
        </>
      )}
    </svg>
  );
}

type News = { unread: boolean; onOpen: () => void };

/**
 * What stays while Home's pages change under it: the header, the foot, and on a phone the bar at
 * the foot. `page` is null where there is nothing to go to, as before the first subscription.
 */
export function HomeFrame({
  page,
  libraryOffered = false,
  collectionsOffered = false,
  live,
  activityKey,
  news = null,
  statusPageUrl,
  onSignOut,
  signingOut,
  children,
}: {
  page: HomePage | null;
  /** Library's release switch. Off, its pages answer 404 and nothing leads to them. */
  libraryOffered?: boolean;
  /** The same for Collections and Plans, which Library leads to. */
  collectionsOffered?: boolean;
  live: boolean;
  activityKey?: string;
  news?: News | null;
  statusPageUrl: string;
  onSignOut: () => void;
  signingOut: boolean;
  children: ReactNode;
}) {
  const path = usePathname();
  const inside = page !== null && page !== "overview";
  const offered = (to: HomePage) =>
    to === "library"
      ? libraryOffered
      : collectionsOffered || !["collections", "plans"].includes(to);
  // A phone has room for the memory's own pages; the tiles of Home lead to Apps and Settings.
  const bar = collectionsOffered
    ? (["overview", "library", "collections", "plans"] as const)
    : (["overview", "library", "apps", "settings"] as const).filter(offered);
  useEffect(() => {
    if (!inside) return;
    // Esc goes one step back, as in a pane. What is open over the page takes it first.
    const back = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog[open], [role='menu']")) return;
      if ((event.target as Element).closest?.("input, textarea, select")) return;
      document.querySelector<HTMLElement>("[data-way-back]")?.click();
    };
    document.addEventListener("keydown", back);
    return () => document.removeEventListener("keydown", back);
  }, [inside]);

  const current = (to: HomePage) => (to === page ? ("page" as const) : undefined);
  return (
    <>
      <div className={styles.frame}>
        <header className={styles.header}>
          <HomeLink
            to="overview"
            className={`${styles.wordmark} ${web.clear}`}
            aria-label="Evermatter home"
          >
            <Wordmark state={live ? "rest" : "off"} activityKey={activityKey} />
          </HomeLink>
          <div className={`${styles.menu} ${web.clear}`}>
            {news && (
              <button
                type="button"
                className={styles.menuItem}
                aria-label={news.unread ? "What’s new, not read yet" : undefined}
                aria-haspopup="dialog"
                onClick={news.onOpen}
              >
                {news.unread && <span className={styles.unread} aria-hidden="true" />}
                What’s new
              </button>
            )}
            {page && (
              <nav className={styles.pages} aria-label="Menu">
                {(["library", "collections", "plans", "apps", "settings"] as const)
                  .filter(offered)
                  .map((to) => (
                    <HomeLink
                      key={to}
                      to={to}
                      className={styles.menuItem}
                      aria-current={current(to)}
                    >
                      {PAGES[to].title}
                    </HomeLink>
                  ))}
              </nav>
            )}
            <span className={styles.theme}>
              <ThemeToggle align="end" />
            </span>
          </div>
        </header>
        <HomeMove page={page} path={path}>
          {children}
        </HomeMove>
        <footer className={styles.foot}>
          {/* Plain links: a page change that leaves Home must warn first while files upload. */}
          <a href={productHref("/exomem/support")}>Support</a>
          <a href={statusPageUrl} target="_blank" rel="noopener noreferrer">
            Service status
          </a>
          <a href={productHref("/exomem/source")} target="_blank" rel="noopener noreferrer">
            Source code
          </a>
          <button type="button" onClick={onSignOut} aria-busy={signingOut || undefined}>
            Sign out
          </button>
        </footer>
      </div>
      {page && (
        // Equal columns, so that Graph finds room when it comes.
        <nav className={styles.bar} aria-label="Pages" data-home-bar>
          {bar.map((to) => (
            <HomeLink key={to} to={to} aria-current={current(to)}>
              <PageIcon page={to} />
              {PAGES[to].title}
            </HomeLink>
          ))}
        </nav>
      )}
    </>
  );
}

type Step = { href: string; title: string };

/**
 * The way back and the title, at the same place on every page behind the first one. A page inside
 * another one names it in `through`; a phone shows only the nearest step.
 */
export function PageHead({
  page,
  through = [],
  title = PAGES[page].title,
  aside,
  children,
}: {
  page: Exclude<HomePage, "overview">;
  through?: readonly Step[];
  title?: string;
  /** At the end of the way here, such as how many items a collection has. */
  aside?: ReactNode;
  /** Beside the title. */
  children?: ReactNode;
}) {
  const steps = [{ href: homePageHref("overview"), title: PAGES.overview.title }, ...through];
  const nearest = steps[steps.length - 1];
  return (
    <>
      <nav className={styles.way} aria-label="The way here">
        <Link
          href={nearest.href}
          prefetch
          className={phone.hitArea}
          data-way-back
          aria-label={steps.length > 1 ? `Back to ${nearest.title}` : undefined}
        >
          <span className={styles.back} aria-hidden="true">
            <svg width="9" height="14" viewBox="0 0 8 12">
              <path d="M6.5 1l-5 5 5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </span>
          <b className={steps.length > 1 ? styles.nearest : undefined}>{nearest.title}</b>
        </Link>
        {steps.length > 1 &&
          steps.map((step) => (
            <span key={step.href} className={styles.step}>
              <Link href={step.href} prefetch>
                <b>{step.title}</b>
              </Link>
              <span aria-hidden="true">›</span>
            </span>
          ))}
        {steps.length === 1 && <span aria-hidden="true">›</span>}
        <span aria-current="page">{title}</span>
        {aside != null && <div className={styles.aside}>{aside}</div>}
      </nav>
      {/* One title, whether or not something stands beside it yet: a new one would lose the focus. */}
      <div className={children ? styles.titleRow : undefined}>
        <h1 className={styles.title}>{title}</h1>
        {children}
      </div>
    </>
  );
}
