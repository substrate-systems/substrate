"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import base from "../../landing/base.module.css";
import { useHydrated } from "../../reading/use-hydrated";

const SAYS_MS = 1600;

/** Code inside a sentence that a press copies (its look: ../reading/reading.module.css). */
export function CopyCode({ text, children }: { text: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), SAYS_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  if (!useHydrated()) return <span data-copies="">{children}</span>;
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Refused, or no clipboard: the text is selected, ready to copy by hand.
      getSelection()?.selectAllChildren(button.current!);
    }
  }
  return (
    <>
      <button
        ref={button}
        type="button"
        data-copies={copied ? "done" : ""}
        aria-label={`Copy ${text}`}
        onClick={copy}
      >
        {children}
        <svg viewBox="0 0 18 18" aria-hidden="true">
          {copied ? (
            <path d="M4 9.5l3.5 3.5L14.5 5.5" />
          ) : (
            <>
              <rect x="6" y="6" width="9" height="9" rx="2" />
              <path d="M12 6V4.5A1.5 1.5 0 0 0 10.5 3h-6A1.5 1.5 0 0 0 3 4.5v6A1.5 1.5 0 0 0 4.5 12H6" />
            </>
          )}
        </svg>
      </button>
      <span className={base.spoken} role="status">
        {copied && "Copied"}
      </span>
    </>
  );
}
