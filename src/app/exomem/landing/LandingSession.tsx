"use client";

import { productHref } from "@/lib/exomem/product-href";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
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
  useEffect(() => {
    let timer = 0;
    let requestTimeout = 0;
    let controller: AbortController | null = null;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      setAuthenticated(null);
      window.clearTimeout(timer);
      window.clearTimeout(requestTimeout);
      // Coalesce browser return events; a newer read supersedes the previous session snapshot.
      controller?.abort();
      timer = window.setTimeout(() => {
        const current = new AbortController();
        controller = current;
        const timeout = window.setTimeout(() => current.abort(), 10_000);
        requestTimeout = timeout;
        void getPrivateJson("/api/evermatter/access/session", current.signal)
          .then(
            (result) => {
              if (!current.signal.aborted)
                setAuthenticated(
                  typeof result.authenticated === "boolean" ? result.authenticated : null
                );
            },
            () => {
              if (!current.signal.aborted) setAuthenticated(null);
            }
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
      window.clearTimeout(timer);
      window.clearTimeout(requestTimeout);
      controller?.abort();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("storage", signInChanged);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return (
    <Session.Provider value={authenticated}>
      <div className={className}>{children}</div>
    </Session.Provider>
  );
}

/** Where an account link leads, by what this browser's session read said. */
export function useLandingAccount() {
  const authenticated = useContext(Session);
  return {
    authenticated,
    href: productHref(authenticated === true ? "/exomem/home" : "/exomem/sign-in"),
  };
}

/** The account link in the header. All its labels keep their room, so nothing moves when it changes. */
export function LandingAccountLink({ className }: { className: string }) {
  const { authenticated, href } = useLandingAccount();
  const label = authenticated === true ? "Home" : authenticated === false ? "Sign in" : "Open";
  return (
    <Link
      href={href}
      className={className}
      aria-label={authenticated === null ? "Open Evermatter" : undefined}
    >
      <OneLabel labels={["Home", "Sign in", "Open"]} label={label} />
    </Link>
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
