"use client";

import { productHref } from "@/lib/exomem/product-href";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useSelectedLayoutSegment } from "next/navigation";
import { EXOMEM_SIGN_IN_EVENT_KEY, getPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import styles from "./EmailStart.module.css";

const Session = createContext<boolean | null>(null);

export function LandingSession({
  children,
  className,
}: {
  children: ReactNode;
  className: string;
}) {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  // No account link shows over the steps of sign-in, and the steps ask for themselves.
  const asks = useSelectedLayoutSegment() !== "sign-in";
  useEffect(() => {
    if (!asks) return;
    let timer = 0;
    let requestTimeout = 0;
    let controller: AbortController | null = null;
    const stop = () => {
      window.clearTimeout(timer);
      window.clearTimeout(requestTimeout);
      const last = controller;
      controller = null;
      last?.abort();
    };
    // The last answer stands until this read has one; a read without an answer makes it unknown.
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      // Coalesce browser return events; a newer read supersedes the previous session snapshot.
      stop();
      timer = window.setTimeout(() => {
        const current = new AbortController();
        controller = current;
        const timeout = window.setTimeout(() => current.abort(), 10_000);
        requestTimeout = timeout;
        const answer = (authenticated: unknown) => {
          if (controller !== current) return;
          setAuthenticated(typeof authenticated === "boolean" ? authenticated : null);
        };
        void getPrivateJson("/api/evermatter/access/session", current.signal)
          .then(
            (result) => answer(result.authenticated),
            () => answer(null)
          )
          .finally(() => window.clearTimeout(timeout));
      }, 0);
    };
    const signInChanged = (event: StorageEvent) => {
      if (event.key === EXOMEM_SIGN_IN_EVENT_KEY) refresh();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("storage", signInChanged);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      stop();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("storage", signInChanged);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [asks]);
  return (
    <Session.Provider value={authenticated}>
      <div className={className}>{children}</div>
    </Session.Provider>
  );
}

/** What this browser's session read said: null until it has answered. */
export const useLandingAccount = () => useContext(Session);

/** The way in, by what the session read said. The page changes into sign-in; Home is a document of its own. */
export function EntryLink({
  soon,
  ...link
}: {
  /** The person is about to follow it, so the page is fetched whole and waits for the press. */
  soon: boolean;
} & Omit<ComponentProps<typeof Link>, "href" | "prefetch" | "onNavigate">) {
  const authenticated = useLandingAccount();
  const href = productHref(authenticated === true ? "/exomem/home" : "/exomem/sign-in");
  return (
    <Link
      {...link}
      href={href}
      prefetch={soon && !authenticated}
      onNavigate={(event) => {
        if (!authenticated) return;
        event.preventDefault();
        window.location.assign(href);
      }}
    />
  );
}

/** The account link in the header. All its labels keep their room, so nothing moves when it changes. */
export function LandingAccountLink({
  className,
  onClick,
}: {
  className: string;
  onClick?: () => void;
}) {
  const authenticated = useLandingAccount();
  const label = authenticated === true ? "Home" : authenticated === false ? "Sign in" : "Open";
  return (
    <EntryLink
      // A tap on a phone gives no notice, so the page waits from the moment that it can be needed.
      soon={authenticated === false}
      className={className}
      onClick={onClick}
      aria-label={authenticated === null ? "Open Evermatter" : undefined}
    >
      <OneLabel labels={["Home", "Sign in", "Open"]} label={label} />
    </EntryLink>
  );
}

/** One label of several, in the room of the widest. */
export function OneLabel({ labels, label }: { labels: readonly string[]; label: string }) {
  return (
    <span className={styles.labels}>
      {labels.map((each) => (
        <span key={each} className={each === label ? undefined : styles.waiting}>
          {each}
        </span>
      ))}
    </span>
  );
}
