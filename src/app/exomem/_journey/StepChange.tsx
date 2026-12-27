"use client";

import { Component, createRef, type ReactNode } from "react";
import { finishEntrances } from "../landing/finish-entrances";
import styles from "./journey.module.css";

/** The design's step change: the old step goes, and then the new one comes, part after part. */
export const STEP_GOES = { duration: 130, easing: "ease-out" };
const COMES = { duration: 420, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" };
const BETWEEN = 45;
const RISE = "translateY(10px)";
/** By then a step has come in, also one that comes with its page. */
const IN_AFTER_MS = 700;
/** A page scrolled further than this goes back to its top with the next step. */
const SCROLLED = 40;

/** What the last step left, for the next one: another flow page may take over from this one. */
type Left = { step: HTMLElement; box: DOMRect };
let left: Left | null = null;

/**
 * The step of a flow page. React swaps the steps at once, so the new one is there for the keyboard
 * and for a screen reader; the old one's elements stand where they stood while they fade.
 */
export class StepChange extends Component<{ stepKey: string; children: ReactNode }> {
  private readonly step = createRef<HTMLDivElement>();
  private readonly going = createRef<HTMLDivElement>();
  /** An old step has gone, and nothing has come yet: the page waits for an answer. */
  private waits = false;

  componentDidMount() {
    this.change();
  }

  getSnapshotBeforeUpdate(before: { stepKey: string }) {
    if (before.stepKey !== this.props.stepKey) this.leave();
    return null;
  }

  componentDidUpdate(before: { stepKey: string }) {
    if (before.stepKey !== this.props.stepKey) this.change();
  }

  componentWillUnmount() {
    this.leave();
  }

  private leave() {
    const step = this.step.current;
    if (!step?.childElementCount) return;
    left = { step, box: step.getBoundingClientRect() };
    // The next step takes it in this same commit, or the person has left the steps.
    queueMicrotask(() => (left = null));
  }

  private change() {
    // In development React rehearses a new part's end: what it left is then the step that shows.
    const old = left?.step === this.step.current ? null : left;
    left = null;
    const step = this.step.current!;
    this.holdPointer(step);
    // The first step of a page is there at once.
    if (!old && !this.waits) return;
    this.waits = !step.childElementCount;
    if (!step.animate) return;
    if (scrollY > SCROLLED) scrollTo({ top: 0, behavior: "instant" });
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (old) this.fade(old);
    const [fade] = this.going.current!.firstElementChild?.getAnimations() ?? [];
    const gone = fade ? STEP_GOES.duration - Number(fade.currentTime) : 0;
    const parts = [...step.children].filter((part) => part.clientHeight);
    parts.forEach((part, index) =>
      part.animate(
        [
          { opacity: 0, transform: RISE },
          { opacity: 1, transform: "none" },
        ],
        { ...COMES, delay: gone + index * BETWEEN, fill: "backwards" }
      )
    );
  }

  /**
   * The second click of a double click must not press what now stands where the button was. It goes
   * through to the ground, which must not take the focus out of the new step's field.
   */
  private holdPointer(step: HTMLElement) {
    const ground = step.parentElement!;
    const keepFocus = (event: Event) => event.preventDefault();
    step.style.pointerEvents = "none";
    ground.addEventListener("mousedown", keepFocus);
    setTimeout(() => {
      step.style.removeProperty("pointer-events");
      ground.removeEventListener("mousedown", keepFocus);
    }, IN_AFTER_MS);
  }

  private fade({ step, box }: Left) {
    const going = this.going.current!;
    going.replaceChildren(step);
    const place = going.getBoundingClientRect();
    step.style.cssText = `position:absolute;left:${box.x - place.x}px;top:${box.y - place.y}px;width:${box.width}px`;
    finishEntrances(step);
    step.animate([{ opacity: 1 }, { opacity: 0 }], { ...STEP_GOES, fill: "forwards" }).onfinish =
      () => step.remove();
  }

  render() {
    return (
      <>
        <div
          key={this.props.stepKey}
          ref={this.step}
          className={styles.step}
          data-field-lines
          data-step
        >
          {this.props.children}
        </div>
        <div ref={this.going} className={styles.stepGoing} aria-hidden="true" inert />
      </>
    );
  }
}
