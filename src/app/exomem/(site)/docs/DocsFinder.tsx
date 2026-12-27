"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { AppMark } from "@/components/exomem/AppMark";
import { McpAddressCode } from "@/components/exomem/mcp-address";
import { CopyLine } from "../../landing/CopyLine";
import { FinderContext } from "../../reading/finder-context";
import { DOCS_APPS } from "./apps";
import styles from "./docs.module.css";

const isAppSection = (id: string) => DOCS_APPS.some(({ section }) => section === id);

const Docs = createContext<{
  chosen: string;
  query: string;
  /** How many sections hold every word that was typed; null while nothing is typed. */
  matches: number | null;
  search: (query: string, page: Element) => void;
} | null>(null);
const useDocs = () => useContext(Docs)!;

/** Of the sections that connect an app, Docs shows one; while somebody searches, what matches. */
export function DocsFinder({ children }: { children: ReactNode }) {
  const [chosen, setChosen] = useState(DOCS_APPS[0].section);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<ReadonlySet<string> | null>(null);

  function search(next: string, page: Element) {
    const words = plain(next).split(/\s+/).filter(Boolean);
    const sections = [...page.querySelectorAll("section[id]")];
    setQuery(next);
    setFound(
      words.length
        ? new Set(
            sections
              .filter(({ textContent }) => {
                const text = plain(textContent);
                return words.every((word) => text.includes(word));
              })
              .map(({ id }) => id)
          )
        : null
    );
  }
  /** Ends a search too. In the same turn as the click, so that the section is there to go to. */
  function reveal(id: string) {
    flushSync(() => {
      setQuery("");
      setFound(null);
      if (isAppSection(id)) setChosen(id);
    });
  }

  // A link from another page, or Back, can name a section that is put away.
  useEffect(() => {
    const follow = () => {
      const id = location.hash.slice(1);
      // A search can show an unchosen app. Keep it chosen when the search ends.
      if (isAppSection(id)) setChosen(id);
      if (!document.getElementById(id)?.matches("[data-away]")) return;
      setQuery("");
      setFound(null);
      requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView());
    };
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);

  return (
    <Docs.Provider value={{ chosen, query, matches: found?.size ?? null, search }}>
      <FinderContext.Provider
        value={{
          hides: (id) => (found ? !found.has(id) : isAppSection(id) && id !== chosen),
          reveal,
        }}
      >
        {children}
      </FinderContext.Provider>
    </Docs.Provider>
  );
}

const plain = (text: string) => text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

export function DocsSearch() {
  const { query, matches, search } = useDocs();
  return (
    <>
      <label className={`${styles.search} ph-no-capture`}>
        <svg viewBox="0 0 18 18" aria-hidden="true">
          <circle cx="8" cy="8" r="5" />
          <path d="M12 12l3.5 3.5" />
        </svg>
        <input
          type="search"
          value={query}
          autoComplete="off"
          placeholder="Find in docs"
          aria-label="Find in docs"
          onChange={(event) =>
            search(event.currentTarget.value, event.currentTarget.closest("main")!)
          }
        />
      </label>
      <p className={styles.found} role="status">
        {matches === 0 && `Nothing in the docs for “${query.trim()}”.`}
        {matches === 1 && "1 section found"}
        {matches !== null && matches > 1 && `${matches} sections found`}
      </p>
    </>
  );
}

/** The address to connect with, when this deployment has one, and the apps to connect. */
export function DocsStart({ address }: { address: string | null }) {
  const { chosen } = useDocs();
  const { reveal } = useContext(FinderContext)!;
  const tiles = useRef<HTMLUListElement>(null);

  function pick(event: MouseEvent, section: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    reveal(section);
    history.replaceState(null, "", `#${section}`);
    // The steps stand under the tiles; where they begin too low to be seen, the page moves up.
    const steps = document.getElementById(section)!;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (steps.getBoundingClientRect().top > innerHeight * 0.72)
      tiles.current!.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
    if (still) return;
    steps.animate([{ opacity: 0.2, transform: "translateY(8px)" }, {}], {
      duration: 320,
      easing: "ease-out",
    });
  }

  return (
    <>
      {address && (
        <div className={styles.address}>
          <CopyLine label="The address, the same for everyone" text={address}>
            <McpAddressCode address={address} />
          </CopyLine>
        </div>
      )}
      <ul ref={tiles} className={styles.apps} aria-label="Your app">
        {DOCS_APPS.map(({ section, mark, name }) => (
          <li key={section}>
            <a
              href={`#${section}`}
              aria-current={section === chosen ? "true" : undefined}
              onClick={(event) => pick(event, section)}
            >
              <AppMark app={mark} />
              {name}
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}
