import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { PointField } from "../engine";
import type { Drawing } from "../types";

/** A field on a page without a picture; `frame` paints the next one. */
function open() {
  const dom = new JSDOM('<!doctype html><div id="layer"><canvas></canvas></div>', {
    url: "http://localhost",
    // Else the document is a hidden one, which the field does not paint for.
    pretendToBeVisual: true,
  });
  const { document } = dom.window;
  let next: FrameRequestCallback | null = null;
  const context = new Proxy({} as Record<string | symbol, unknown>, {
    get: (values, name) => values[name] ?? (() => ({ addColorStop() {} })),
  });
  const canvas = document.querySelector("canvas")!;
  Object.defineProperty(canvas, "getContext", { value: () => context });
  Object.assign(globalThis, {
    window: dom.window,
    document,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle,
    innerWidth: 1440,
    innerHeight: 900,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false }),
    DOMRect: class {
      constructor(
        readonly left: number,
        readonly top: number,
        readonly width: number,
        readonly height: number
      ) {}
    },
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (paint: FrameRequestCallback) => {
      next = paint;
      return 1;
    },
    cancelAnimationFrame: () => {},
  });
  const target = { x: 0, y: 0, radius: 2, alpha: 0.3, lit: 0 };
  const field = new PointField(canvas, document.getElementById("layer")!, () => ({
    element: null,
    lay: () => ({ targets: Array.from({ length: 460 }, () => target), links: [], reach: 0 }),
  }));
  const picture = (element: HTMLElement | null): Drawing => ({
    element,
    lay: () => ({ targets: field.points.map(() => target), links: [], reach: 0 }),
  });
  return {
    field,
    picture,
    card: document.body.appendChild(document.createElement("div")),
    frame() {
      const paint = next;
      next = null;
      paint!(performance.now());
      return next !== null;
    },
  };
}

// Catches a frame that throws, after which the picture stands still for as long as the page is open.
test("sparks end with the drawing whose card they fly to, also when another drawing shows", () => {
  const { field, picture, card, frame } = open();
  const remove = field.add(picture(card));
  frame();
  let answer: HTMLElement | null = card;
  field.fly({ left: 0, top: 0, width: 10, height: 10 }, () => {
    const { left, top } = answer!.getBoundingClientRect();
    return { x: left, y: top };
  });
  frame();

  // The page changes: React takes the card away, and the drawing with it.
  answer = null;
  remove();
  assert.equal(frame(), true, "the field goes on");
  assert.doesNotThrow(frame);
});
