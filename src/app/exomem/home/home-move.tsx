"use client";

import { Component, createRef, type ReactNode } from "react";
import { continueFrom } from "../landing/continue-from";
import type { HomePage } from "./home-frame";
import { behindHash } from "./library-name";
import styles from "./home-frame.module.css";

/** Left to right, as in the bar and the menu: a move sideways goes the way that they stand. */
const ORDER: readonly HomePage[] = [
  "overview",
  "library",
  "collections",
  "plans",
  "apps",
  "settings",
];

const GROW = { duration: 540, easing: "cubic-bezier(.22, .9, .24, 1)" };
const RISES = {
  duration: 460,
  delay: 60,
  easing: "cubic-bezier(.2, .86, .2, 1)",
  fill: "backwards",
} as const;
const COMES_BESIDE = {
  duration: 400,
  delay: 80,
  easing: "cubic-bezier(.2, .8, .2, 1)",
  fill: "backwards",
} as const;
const SHOWS = { duration: 340, easing: "ease", fill: "backwards" } as const;
const SEEN = [{ opacity: 0 }, { opacity: 1 }];
const GONE = [{ opacity: 1 }, { opacity: 0 }];
const TILE_RADIUS = 18;

type Box = Pick<DOMRect, "left" | "top" | "right" | "bottom" | "width" | "height">;

/** What a page leaves behind for the moment in which it goes. */
type Left = {
  parts: Element[];
  /** Where the page stood in the window. */
  box: Box;
  /** Where its tile of the page that comes stood, while it was in sight. */
  tile: Box | null;
};

type Props = {
  /** Which page `children` is; null where there is only one. */
  page: HomePage | null;
  /** The address without its "#": a part of Library is a page of its own under the same entry. */
  path?: string | null;
  children: ReactNode;
};

function tileOf(page: HomePage | null, within: Element): Box | null {
  const tile = page && within.querySelector(`[data-tile="${page}"]`)?.closest("section");
  const box = tile?.getBoundingClientRect();
  return box && box.bottom > 0 && box.top < window.innerHeight ? box : null;
}

/** `clip-path` that shows only `part` of an element that stands at `whole`. */
function only(part: Box, whole: Box, radius: number): string {
  const edges = [
    part.top - whole.top,
    whole.right - part.right,
    whole.bottom - part.bottom,
    part.left - whole.left,
  ];
  return `inset(${edges.map((edge) => `${edge}px`).join(" ")} round ${radius}px)`;
}

function at(box: Box, radius: number): Keyframe {
  return {
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    borderRadius: `${radius}px`,
  };
}

/**
 * The change from one page of Home to another, under a header and a bar that stay. A tile grows
 * into its page, and the page goes back into it; neighbours pass sideways.
 *
 * As on the public pages (PageChange.tsx), the router swaps the pages when the new one is there,
 * so nothing waits for the network, and Back, Forward and a second press are the router's own. The
 * old page's elements then stand for a moment where they stood.
 */
export class HomeMove extends Component<Props> {
  private readonly place = createRef<HTMLElement>();
  private readonly going = createRef<HTMLDivElement>();
  private readonly shape = createRef<HTMLDivElement>();
  private running: Animation[] = [];
  /** The last press was in the bar, whose entries stand side by side. */
  private fromBar = false;
  /** Set by Back and Forward until the page is there. */
  private travelled: { drawn: boolean } | null = null;
  /** What the router keeps with this place in the history. */
  private entry: unknown = null;
  /** The frame in which a new part's title is looked for. */
  private looks = 0;

  componentDidMount() {
    document.addEventListener("click", this.pressed, { capture: true });
    document.addEventListener("keydown", this.typed, { capture: true });
    // Before the router's own listener, after which the new page is there.
    window.addEventListener("popstate", this.travel, { capture: true });
    window.addEventListener("hashchange", this.jumped);
    this.entry = window.history.state;
  }

  componentWillUnmount() {
    document.removeEventListener("click", this.pressed, { capture: true });
    document.removeEventListener("keydown", this.typed, { capture: true });
    window.removeEventListener("popstate", this.travel, { capture: true });
    window.removeEventListener("hashchange", this.jumped);
    this.goesOn();
    this.stop();
  }

  /** Whoever goes on before the title is there keeps the focus where they put it. */
  private readonly goesOn = () => cancelAnimationFrame(this.looks);

  /**
   * Shift, Control or Alt alone moves nobody on: it also silences a screen reader. A field that a
   * browser fills in can send a plain event, without a key.
   */
  private readonly typed = (event: KeyboardEvent) => {
    if (event.key && !event.getModifierState(event.key)) this.goesOn();
  };

  private readonly pressed = (event: MouseEvent) => {
    this.goesOn();
    this.fromBar = Boolean((event.target as Element).closest?.("[data-home-bar]"));
    // A link pressed before Back has shown its page goes on as a link.
    if ((event.target as Element).closest?.("a[href]")) this.travelled = null;
    this.entry = window.history.state;
  };

  /**
   * A link to another "#" of the same page is the browser's own jump, whose place in the history
   * holds nothing for the router: on the way back to it, only the address would change.
   */
  private readonly jumped = () => {
    if (window.history.state === null && this.entry)
      window.history.replaceState({ ...this.entry, place: undefined }, "");
  };

  private readonly travel = (event: PopStateEvent) => {
    this.goesOn();
    this.fromBar = false;
    // A jump on the page itself is no way back to another one.
    if (window.location.pathname === this.props.path) return;
    // A swipe back on a phone has shown the page already; it would come twice.
    this.travelled = { drawn: event.hasUAVisualTransition };
  };

  /** Runs just before React takes the old page out. */
  getSnapshotBeforeUpdate(before: Props): Left | null {
    const { page } = this.props;
    if (before.page === page || !before.page || !page || this.travelled?.drawn) return null;
    const place = this.place.current!;
    if (
      typeof place.animate !== "function" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return null;
    // A page that still comes is taken as it stands.
    this.stop();
    return {
      parts: [...place.children],
      box: place.getBoundingClientRect(),
      tile: tileOf(page, place),
    };
  }

  componentDidUpdate(before: Props, _state: unknown, left: Left | null) {
    const { page, path } = this.props;
    if (before.page === page && before.path === path) return;
    this.entry = window.history.state ?? this.entry;
    if (before.page === page) {
      // One part of Library to another: the title is read out, and the keyboard goes on there.
      if (!this.travelled) {
        // The router looks for what the "#" names, finds nothing and leaves the page where it was.
        window.scrollTo({ top: 0, behavior: "instant" });
        this.focusTitle();
      }
      this.travelled = null;
      return;
    }
    // From now on a page comes in as a whole (home-pages.module.css).
    if (before.page && page) this.place.current!.dataset.moved = "";
    const travelled = this.travelled !== null;
    this.travelled = null;
    if (!before.page || !page) return;
    // On Back and Forward the browser finds the place by itself.
    if (!travelled) window.scrollTo({ top: 0, behavior: "instant" });
    this.moveFocus(before.page);
    if (left) this.move(before.page, page, left);
  }

  /**
   * A page with a name behind its "#" draws nothing until the address stands in the browser, which
   * can take some frames where the device is busy. So its title is waited for, about a second long.
   */
  private focusTitle(frames = 60) {
    this.goesOn();
    this.looks = requestAnimationFrame(() => {
      if (frames > 0 && !this.place.current!.querySelector("h1")) this.focusTitle(frames - 1);
      else this.moveFocus(null);
    });
  }

  /**
   * The keyboard goes on at the part that the address names, or else at the new page's title, and
   * after a return at the tile it left. A part in a pane takes the focus as the pane opens.
   */
  private moveFocus(from: HomePage | null) {
    const place = this.place.current!;
    const named = document.getElementById(behindHash());
    if (named?.closest("dialog")) return;
    if (named && !named.hidden)
      return continueFrom(named.querySelector<HTMLElement>("h2") ?? named);
    const tile = from && place.querySelector<HTMLElement>(`[data-tile="${from}"]`);
    if (tile) return tile.focus({ preventScroll: true });
    const title = place.querySelector<HTMLElement>("h1");
    if (title) continueFrom(title);
  }

  private move(from: HomePage, to: HomePage, left: Left) {
    const place = this.place.current!;
    const here = place.getBoundingClientRect();
    this.hold(left, here);
    const going = this.going.current!;
    if (this.fromBar || (from !== "overview" && to !== "overview")) {
      const way = Math.sign(ORDER.indexOf(to) - ORDER.indexOf(from));
      this.goes(
        going,
        [
          { opacity: 1, transform: "none" },
          { opacity: 0, transform: `translateX(${-36 * way}px)` },
        ],
        200
      );
      this.run(
        place,
        [
          { opacity: 0, transform: `translateX(${44 * way}px)` },
          { opacity: 1, transform: "none" },
        ],
        COMES_BESIDE
      );
      return;
    }
    const back = to === "overview";
    const tile = back ? tileOf(from, place) : left.tile;
    if (!tile) {
      this.goes(going, GONE, 180);
      this.run(
        place,
        [
          {
            opacity: 0,
            transform: `translateY(${back ? -20 : 34}px) scale(.965)`,
            transformOrigin: "50% 0",
          },
          { opacity: 1, transform: "none", transformOrigin: "50% 0" },
        ],
        RISES
      );
      return;
    }
    // The part of the page that shows: what lies under the window's foot need not move.
    const page = back ? left.box : here;
    const bottom = Math.min(Math.max(page.bottom, tile.bottom), window.innerHeight);
    const area = {
      left: page.left,
      right: page.right,
      width: page.width,
      top: page.top,
      bottom,
      height: bottom - page.top,
    };
    const shape = this.shape.current!;
    if (back) {
      this.goes(going, GONE, 300);
      this.run(
        going,
        [{ clipPath: only(area, left.box, 0) }, { clipPath: only(tile, left.box, TILE_RADIUS) }],
        GROW
      );
      this.run(
        shape,
        [
          { ...at(area, 0), opacity: 0 },
          { opacity: 1, offset: 0.5 },
          { ...at(tile, TILE_RADIUS), opacity: 1 },
        ],
        GROW
      );
      this.run(place, SEEN, { ...SHOWS, delay: 120 });
    } else {
      this.goes(going, GONE);
      this.run(
        shape,
        [
          { ...at(tile, TILE_RADIUS), opacity: 1 },
          { opacity: 1, offset: 0.35 },
          { ...at(area, 0), opacity: 0 },
        ],
        GROW
      );
      this.run(
        place,
        [{ clipPath: only(tile, here, TILE_RADIUS) }, { clipPath: only(area, here, 0) }],
        GROW
      );
      this.run(place, SEEN, { ...SHOWS, delay: 70 });
    }
  }

  /** Puts the old page back where it stood, over the new one. */
  private hold({ parts, box }: Left, here: Box) {
    const going = this.going.current!;
    const place = this.place.current!;
    going.style.top = `${place.offsetTop + box.top - here.top}px`;
    going.style.left = `${place.offsetLeft}px`;
    going.style.width = `${box.width}px`;
    going.replaceChildren(...parts);
    // An element that moves begins the entrances of its styles again.
    for (const animation of going.getAnimations({ subtree: true }))
      if (
        animation instanceof CSSAnimation &&
        Number.isFinite(animation.effect!.getComputedTiming().endTime)
      )
        animation.finish();
  }

  private goes(going: HTMLElement, frames: Keyframe[], duration = 240) {
    const animation = this.run(going, frames, { duration, easing: "ease", fill: "forwards" });
    animation.onfinish = () => {
      going.replaceChildren();
      animation.cancel();
    };
  }

  private run(element: Element, frames: Keyframe[], options: KeyframeAnimationOptions): Animation {
    const animation = element.animate(frames, options);
    this.running.push(animation);
    return animation;
  }

  private stop() {
    for (const animation of this.running) animation.cancel();
    this.running = [];
    this.going.current?.replaceChildren();
  }

  render() {
    return (
      <>
        <div ref={this.shape} className={styles.shape} aria-hidden="true" />
        <main ref={this.place} className={styles.main}>
          {this.props.children}
        </main>
        <div ref={this.going} className={styles.going} aria-hidden="true" inert />
      </>
    );
  }
}
