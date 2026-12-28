"use client";

import { Component, createRef, type ReactNode, type RefObject } from "react";
import type { PointField } from "@/components/exomem/point-field/engine";
import { holdPointer } from "../_journey/hold-pointer";
import { continueFrom } from "../landing/continue-from";
import { finishEntrances } from "../landing/finish-entrances";
import styles from "./PageChange.module.css";

/** The old text goes, and then the new one comes and rises. */
const GOES = { duration: 150, easing: "ease-out" };
const COMES = { duration: 460, easing: "cubic-bezier(.2,.7,.2,1)" };
const RISE = "translateY(16px)";

type Props = {
  /** Which page `children` is. */
  page: string | null;
  header: RefObject<HTMLElement | null>;
  field: PointField | null;
  /** Opens an address of this site. */
  open(href: string): void;
  /** The page has taken the old one's place. */
  onShown(page: string | null): void;
  children: ReactNode;
};
/** What a page leaves behind for the moment in which it goes. */
type Left = { parts: Element[]; opacity: string; scrolled: [Element, number, number][] };

/**
 * The change from one public page to another, under a header and a point field that stay.
 *
 * The router swaps the pages when the new one is ready, so nothing here waits for the network, and
 * Back, Forward and a second click are the router's own. After the swap the old page's elements
 * stand where they stood for 150 ms, over the new page, and then the new one comes.
 *
 * React's `<ViewTransition>` does less: it leaves out Back and Forward, holds up a second
 * navigation, and ends the light and dark turn (theme-turn.ts).
 */
export class PageChange extends Component<Props> {
  private readonly place = createRef<HTMLDivElement>();
  private readonly going = createRef<HTMLDivElement>();
  /** Runs while the old page goes; the new one waits for its end. */
  private leaving: Animation | null = null;
  /** Where the reader stands. A browser can move the page before it reports that it went back. */
  private stands = 0;
  /** Where the reader stood on the page that goes. */
  private stood = 0;
  /** The address of the page that shows. */
  private path = "";
  /** What the router keeps in the history for the page that shows. */
  private entry: unknown = null;
  /** Set by Back and Forward to another page, until that page is there. */
  private travelled: { path: string; drawn: boolean } | null = null;

  componentDidMount() {
    this.stands = scrollY;
    this.path = location.pathname;
    this.entry = history.state;
    window.addEventListener("scroll", this.scrolled, { passive: true });
    window.addEventListener("hashchange", this.jumped);
    // Before the router's own listener, after which the new page is there.
    window.addEventListener("popstate", this.travel, { capture: true });
    // Not through React: for a moment after a change it still takes the old page's parts for its own,
    // and a press on them reaches no handler of this component.
    this.going.current!.addEventListener("click", this.follow);
    this.going.current!.addEventListener("mousedown", this.hold);
    this.going.current!.addEventListener("submit", this.hold);
  }

  componentWillUnmount() {
    window.removeEventListener("scroll", this.scrolled);
    window.removeEventListener("hashchange", this.jumped);
    window.removeEventListener("popstate", this.travel, { capture: true });
    this.letGo();
  }

  private readonly scrolled = () => {
    this.stands = scrollY;
    if (this.leaving) this.keepHeader();
  };

  /**
   * A plain link to a part of the page is the browser's own jump, whose place in the history holds
   * nothing for the router: on the way back to it from another page, only the address would change.
   */
  private readonly jumped = () => {
    if (history.state === null) history.replaceState(this.entry, "");
  };

  private readonly travel = (event: PopStateEvent) => {
    const path = location.pathname;
    // A swipe back on a phone has shown the page already; it would come twice.
    this.travelled = path === this.path ? null : { path, drawn: event.hasUAVisualTransition };
  };

  /** Runs just before React takes the old page out. */
  getSnapshotBeforeUpdate(before: Props): Left | null {
    // While one page still goes, the page that comes next takes the place of the one in between.
    if (before.page === this.props.page || this.leaving || this.travelled?.drawn) return null;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
    const place = this.place.current!;
    const main = place.querySelector("main");
    if (!main) return null;
    this.props.field?.takeBack();
    return {
      parts: [...place.children].filter((part) => part.tagName !== "SCRIPT"),
      opacity: getComputedStyle(main).opacity,
      scrolled: [...main.querySelectorAll("*")]
        .filter((part) => part.scrollTop || part.scrollLeft)
        .map((part) => [part, part.scrollLeft, part.scrollTop]),
    };
  }

  componentDidUpdate(before: Props, _state: unknown, left: Left | null) {
    this.entry = history.state ?? this.entry;
    if (before.page === this.props.page) return;
    // On Back and Forward the browser finds the place by itself.
    if (this.travelled?.path !== location.pathname) this.start();
    this.travelled = null;
    this.path = location.pathname;
    // The first step of a flow page comes where a part of the old page stood.
    const step = this.place.current!.querySelector<HTMLElement>("[data-step]");
    if (step) holdPointer(step);
    if (left) this.leave(left);
    else if (!this.leaving) this.props.onShown(this.props.page);
  }

  /** The new page opens at its top, or at the part that its address names. */
  private start() {
    const part = location.hash && document.getElementById(location.hash.slice(1));
    // The router leaves the page where it is when the top of the new text would show already.
    if (!part) scrollTo({ top: 0, behavior: "instant" });
    // A step puts the focus where the person goes on typing.
    if (!part && this.place.current!.contains(document.activeElement)) return;
    const from = part || this.place.current!.querySelector("main");
    if (from) continueFrom(from);
  }

  /** The page that goes no longer brings the next one. */
  private letGo() {
    if (this.leaving) this.leaving.onfinish = this.leaving.oncancel = null;
    this.leaving = null;
  }

  private leave({ parts, opacity, scrolled }: Left) {
    this.letGo();
    const going = this.going.current!;
    this.stood = this.stands;
    going.style.paddingTop = `${this.props.header.current!.offsetHeight}px`;
    going.replaceChildren(...parts);
    // An element that moves loses its place and begins the entrances of its styles again.
    going.scrollTop = this.stood;
    for (const [part, x, y] of scrolled) part.scrollTo({ left: x, top: y, behavior: "instant" });
    finishEntrances(going);
    this.place.current!.toggleAttribute("data-waiting", true);
    this.props.field?.pin();
    // Only the text goes. The foot stands until the new page comes, as in the design.
    this.leaving = going
      .querySelector("main")!
      .animate([{ opacity }, { opacity: 0 }], { ...GOES, fill: "forwards" });
    // A fade that something cancels must not leave the new page hidden.
    this.leaving.onfinish = this.leaving.oncancel = () => this.arrive();
    this.keepHeader();
  }

  /** The header is part of the page, so it would jump to the new page's top before the text does. */
  private keepHeader() {
    this.props.header.current!.style.translate = `0 ${scrollY - this.stood}px`;
  }

  private arrive() {
    this.letGo();
    this.going.current!.replaceChildren();
    this.props.header.current!.style.removeProperty("translate");
    const place = this.place.current!;
    place.removeAttribute("data-waiting");
    place.querySelector("main")?.animate(
      [
        { opacity: 0, transform: RISE },
        { opacity: 1, transform: "none" },
      ],
      COMES
    );
    this.props.field?.unpin();
    this.props.onShown(this.props.page);
  }

  /** React no longer listens to the page that goes, and a second click must still count. */
  private readonly follow = (event: MouseEvent) => {
    const link = (event.target as Element).closest("a");
    if (!link || link.target || link.origin !== location.origin) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    this.props.open(link.pathname + link.search + link.hash);
  };

  /**
   * The rest of a double press on the landing's email field. The browser would send the form itself,
   * and give the focus of the new page to the button that goes.
   */
  private readonly hold = (event: Event) => event.preventDefault();

  render() {
    return (
      <>
        <div ref={this.place} className={styles.place}>
          {this.props.children}
        </div>
        <div ref={this.going} className={styles.going} aria-hidden="true" />
      </>
    );
  }
}
