"use client";

import { useCallback, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { FlowField, type FieldKind } from "@/components/exomem/FlowField";
import { PairedTiles } from "@/components/exomem/PairedTiles";
import { CLIENT_PLATFORM_GLYPHS } from "@/lib/exomem-hosted/client-platforms";
import { productHref } from "@/lib/exomem/product-href";
import base from "../landing/base.module.css";
import { InSite } from "./in-site";
import { JourneyHeader } from "./JourneyHeader";
import { RequestLine } from "./RequestLine";
import { SourceLink } from "./SourceLink";
import { STEP_GOES, StepChange } from "./StepChange";
import styles from "./journey.module.css";

/** Once the old step's text has gone, the tile glides to its new place and size. */
const GLIDE = {
  delay: STEP_GOES.duration,
  duration: 480,
  easing: "cubic-bezier(0.2, 0.7, 0.2, 1)",
  fill: "backwards",
} as const;
/** Where the tile was last, on the page: another flow page may take over from this one. */
let tileWas: {
  x: number;
  y: number;
  width: number;
  beside: string | null;
  /** A wait has held it there, so nothing goes before it glides on. */
  stayed?: boolean;
} | null = null;
/** How many flow pages show: with none left, the next one's tile has no place to come from. */
let showing = 0;

/** The app tile: its glyph is a mark, not a logo, and its name is the tile's title. */
export type AppTile = {
  name: string;
  glyph: ReactNode;
  glyphSize: number;
  /** An app that asks to connect: where its request comes from, which its name cannot say. */
  requestFrom?: string;
};

/** The tile for an app, from its platform and where its codes go (the board's APPS). */
export function appTile(app: { displayName: string; platform: string | null; loopback: boolean }) {
  // A loopback app runs in a terminal on this computer: Claude Code, Codex or any CLI.
  if (app.loopback) return { name: app.displayName, glyph: ">_", glyphSize: 21 };
  // `platform` is the closed client_platform set (claude | openai).
  if (app.platform === "claude" || app.platform === "openai") {
    return {
      name: app.displayName,
      glyph: CLIENT_PLATFORM_GLYPHS[app.platform],
      glyphSize: 27,
    };
  }
  return { name: app.displayName, glyph: "MCP", glyphSize: 15 };
}

/** What the tiles show, from the step. */
function tilesState(kind: FieldKind): "idle" | "connecting" | "connected" | "stopped" {
  if (kind === "go") return "connecting";
  if (kind === "done") return "connected";
  if (kind === "stop") return "stopped";
  return "idle";
}

type JourneyPageProps = {
  kind: FieldKind;
  /** The app that opened the page; none when the person started on our site. */
  app?: AppTile;
  /** Signed in: the email in the header. */
  headerEmail?: string | null;
  /** Signed in, the wordmark goes to Home, also on a step that names no account. */
  signedIn?: boolean;
  /** Signed out, where the wordmark leads, for a page that can stand on another site's host. */
  mainPage?: string;
  /** Where the source link of the foot leads, for a page like that; null on the source page itself. */
  sourcePage?: string | null;
  /** Changes when the flow shows a new step. */
  stepKey: string;
  /** A person started this transition; initial loading leaves focus alone. */
  focusHeading?: boolean;
  /** Changes when the same status must be heard again, such as a repeated failed sign-in. */
  announceKey?: number;
  onPairMotionComplete?: (state: "connecting" | "connected") => void;
  /** None while the page waits for its first answer. */
  children?: ReactNode;
};

export function JourneyPage({
  kind,
  app,
  headerEmail,
  signedIn = !!headerEmail,
  mainPage,
  sourcePage = productHref("/exomem/source"),
  stepKey,
  focusHeading = false,
  announceKey = 0,
  onPairMotionComplete,
  children,
}: JourneyPageProps) {
  const content = useRef<HTMLDivElement>(null);
  const announceAgain = useRef<() => void>(() => {});
  const previousStep = useRef<string | null>(null);
  const status = useRef<HTMLDivElement>(null);
  // Connecting ends once the tiles' cycle and the whole field have both played, however
  // fast the answer came; the seal that follows is the tiles' own. A layout effect resets
  // the step before the parts' own effects run, so it never erases a part's report.
  const played = useRef({ tiles: false, field: false });
  useLayoutEffect(() => {
    played.current = { tiles: false, field: false };
  }, [kind]);
  const settle = useCallback(
    (part: "tiles" | "field", state: "connecting" | "connected") => {
      played.current[part] = true;
      const { tiles, field } = played.current;
      if (tiles && (field || state === "connected")) onPairMotionComplete?.(state);
    },
    [onPairMotionComplete]
  );
  const tilesPlayed = useCallback(
    (state: "connecting" | "connected") => settle("tiles", state),
    [settle]
  );
  const fieldLit = useCallback(() => settle("field", "connecting"), [settle]);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    let written: string | null = null;
    let marked = false;
    const announce = (again = false) => {
      const current = element.cloneNode(true) as HTMLElement;
      current
        .querySelectorAll('[aria-hidden="true"], [inert]')
        .forEach((hidden) => hidden.remove());
      const message = [
        current.querySelector("h1"),
        ...current.querySelectorAll("[data-step-status]"),
      ]
        .map((node) => node?.textContent?.trim())
        .filter(Boolean)
        .join(". ");
      if (!status.current || (message === written && !again)) return;
      // A screen reader repeats a status only when the text changes, so a repeat
      // alternates a trailing no-break space, which is not read aloud.
      marked = again && message === written ? !marked : false;
      written = message;
      status.current.textContent = marked ? `${message}\u00a0` : message;
    };
    announceAgain.current = () => announce(true);
    announce();
    const observer = new MutationObserver(() => announce());
    observer.observe(element, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-hidden", "inert"],
    });
    return () => observer.disconnect();
  }, []);
  const announcedKey = useRef(announceKey);
  useLayoutEffect(() => {
    if (announcedKey.current === announceKey) return;
    announcedKey.current = announceKey;
    announceAgain.current();
  }, [announceKey]);
  useLayoutEffect(() => {
    if (focusHeading && previousStep.current !== stepKey) {
      // A step's own field comes first (a selector list would pick the h1, which precedes it).
      const step = content.current?.querySelector("[data-step]");
      const target =
        step?.querySelector<HTMLElement>("[data-step-focus]") ??
        step?.querySelector<HTMLElement>("h1");
      target?.focus({ preventScroll: true });
    }
    previousStep.current = stepKey;
  }, [stepKey, focusHeading]);
  const tiles = useRef<HTMLDivElement>(null);
  const beside = app?.name ?? null;
  const waits = !children;
  useLayoutEffect(() => {
    showing += 1;
    return () => {
      showing -= 1;
      queueMicrotask(() => {
        if (!showing) tileWas = null;
      });
    };
  }, []);
  useLayoutEffect(() => {
    const tile = tiles.current?.querySelector<HTMLElement>("[data-own-tile]");
    const column = tiles.current?.parentElement;
    if (!tile || !column) return;
    const place = () => {
      const box = tile.getBoundingClientRect();
      return {
        x: box.left + scrollX + box.width / 2,
        y: box.top + scrollY + box.height / 2,
        width: box.width,
        beside,
      };
    };
    const [was, is] = [tileWas, place()];
    // Beside the same app as before, the two glide together.
    const gliding = beside && was?.beside === beside ? tile.parentElement! : tile;
    const from =
      was && `translate(${was.x - is.x}px, ${was.y - is.y}px) scale(${was.width / is.width})`;
    if (from && waits) {
      // It stays where it was until it knows what comes under it.
      gliding.style.transform = from;
      tileWas = { ...was, stayed: true };
      return () => {
        gliding.style.transform = "";
      };
    }
    if (from && !matchMedia("(prefers-reduced-motion: reduce)").matches)
      gliding.animate?.([{ transform: from }, { transform: "none" }], {
        ...GLIDE,
        delay: was.stayed ? 0 : GLIDE.delay,
      });
    tileWas = is;
    // The step can grow or shrink before the next one comes.
    const follow = new ResizeObserver(() => {
      if (!gliding.getAnimations?.().length) tileWas = place();
    });
    follow.observe(column);
    return () => follow.disconnect();
  }, [stepKey, beside, waits]);
  const field = <FlowField kind={kind} onLit={onPairMotionComplete ? fieldLit : undefined} />;
  const text = (
    <>
      <div className={styles.center} data-field-content>
        <div className={styles.column}>
          <div ref={tiles} data-field-clear>
            <PairedTiles
              state={tilesState(kind)}
              app={app}
              onMotionComplete={onPairMotionComplete ? tilesPlayed : undefined}
            />
          </div>
          <div ref={content} className={styles.content}>
            <StepChange stepKey={stepKey}>{children}</StepChange>
          </div>
        </div>
      </div>
      <div className={styles.foot} data-field-content>
        {app?.requestFrom ? <RequestLine from={app.requestFrom} /> : null}
        {sourcePage === null ? null : <SourceLink href={sourcePage} />}
      </div>
      <div ref={status} className={styles.status} role="status" aria-live="polite" aria-atomic />
    </>
  );
  // In the public site only the text comes and goes with the page.
  return useContext(InSite) ? (
    <div className={`${styles.page} ${styles.inSite}`} data-alive-surface>
      {field}
      <main className={styles.text}>{text}</main>
    </div>
  ) : (
    <main className={`${base.page} ${styles.page} brand-evermatter`} data-alive-surface>
      {field}
      <JourneyHeader signedIn={signedIn} email={headerEmail} mainPage={mainPage} />
      {text}
    </main>
  );
}
