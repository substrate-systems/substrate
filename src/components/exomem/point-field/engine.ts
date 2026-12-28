import { clamp01, easeInOut, seeded, TAU } from "./math";
import type {
  Channels,
  Drawing,
  FieldPoint,
  Frame,
  LabelStyle,
  Layout,
  Link,
  Palette,
  Pulse,
} from "./types";

/** Narrower than this is a phone: fewer points, and the drawings' phone layouts. */
export const PHONE_WIDTH = 700;
const PHONE_POINTS = 300;
const POINTS = 460;

/** Below this many pixels per frame a point counts as arrived. */
const STILL = 0.03;
/** A phone's address bar takes less than this when it slides away; that is not a new window. */
const ADDRESS_BAR = 190;

type Scene = { layout: Layout; width: number; height: number };
type LiveLink = { a: number; b: number; value: number; goal: number };
type Light = { a: number; b: number; until: number; drawing: Drawing };
type Running = Light & { from: number; duration: number; stay: number };
type Flight = {
  x: number;
  y: number;
  to: number | (() => { x: number; y: number });
  from: number;
  duration: number;
  bend: number;
};

/** Runs before each frame is painted; returns true while it still moves something. */
export type Follower = (time: number) => boolean;

/**
 * One canvas that draws every picture on a page with the same points. It paints only while
 * something moves: at rest, in a hidden tab and under reduced motion it stops, and `wake()`
 * starts it again.
 */
export class PointField {
  readonly points: FieldPoint[];
  readonly count: number;
  readonly phone: boolean;
  readonly touch: boolean;
  readonly reduced: boolean;
  width = 0;
  height = 0;
  palette: Palette;

  private readonly ctx: CanvasRenderingContext2D;
  /**
   * On a phone the page scrolls ahead of the canvas, so the canvas is part of the page there and
   * is drawn with a margin above and below; a drawing then never lags behind its card.
   */
  private readonly inPage: boolean;
  private font = "";
  private ratio = 1;
  private margin = 0;
  private placedInPage: boolean | null = null;

  private readonly rest: Drawing;
  private readonly drawings = new Set<Drawing>();
  private readonly scenes = new Map<Drawing, Scene>();
  private readonly followers = new Set<Follower>();
  private readonly links = new Map<number, LiveLink>();
  private readonly lights = new Map<number, Light>();
  private running: Running[] = [];
  private flights: Flight[] = [];
  private current: Drawing | null = null;
  private lastTop = 0;
  private lastShift = 0;

  private request = 0;
  private held = false;
  private pinned = false;
  private still = false;
  /** The last frame has shown points. */
  paints = false;
  private readonly cleanup: (() => void)[] = [];
  private readonly sizes: ResizeObserver;

  private pointer = { x: -1e4, y: -1e4, inside: false, light: 0, push: 0 };
  /** When a finger is down: its last move. When lifted: that time, negated. */
  private finger = 0;
  private walk = { x: 0, y: 0, scroll: -1, movedAt: 0 };
  private warmth = 0;
  private readonly random = seeded(7);

  constructor(
    readonly canvas: HTMLCanvasElement,
    /** The page-high element that holds the canvas. */
    private readonly layer: HTMLElement,
    /** Makes the drawing for the parts of the page that have none of their own. */
    rest: (field: PointField) => Drawing
  ) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser has no 2D canvas.");
    this.ctx = ctx;
    this.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.touch = matchMedia("(pointer: coarse)").matches;
    this.phone = innerWidth < PHONE_WIDTH;
    this.inPage = this.touch && this.phone;
    this.count = this.phone ? PHONE_POINTS : POINTS;
    this.palette = this.readPalette();
    const { next } = this.random;
    this.points = Array.from({ length: this.count }, () => ({
      x: next() * innerWidth,
      y: next() * innerHeight,
      vx: 0,
      vy: 0,
      radius: 1.5,
      alpha: 0,
      lit: 0,
      seed: next(),
      pull: 0.03 + next() * 0.045,
      leavesAt: 0,
      litUntil: 0,
    }));
    this.rest = rest(this);

    const listen = <T extends EventTarget>(
      target: T,
      type: string,
      run: (event: never) => void
    ) => {
      target.addEventListener(type, run as EventListener, { passive: true });
      this.cleanup.push(() => target.removeEventListener(type, run as EventListener));
    };
    listen(window, "scroll", this.stir);
    listen(window, "resize", () => this.resize());
    listen(window, "pageshow", this.wake);
    listen(window, "focus", this.wake);
    listen(document, "visibilitychange", this.wake);
    listen(canvas, "contextrestored", () => this.resize());
    listen(window, "pointermove", (event: PointerEvent) => {
      if (this.touch || event.pointerType !== "mouse") return;
      this.pointer.x = event.clientX;
      this.pointer.y = event.clientY;
      this.pointer.inside = true;
      this.stir();
    });
    listen(document.documentElement, "pointerleave", () => {
      if (this.touch) return;
      this.pointer.inside = false;
      this.stir();
    });
    const finger = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      this.finger = performance.now();
      this.pointer.x = this.walk.x = touch.clientX;
      this.pointer.y = this.walk.y = touch.clientY;
      this.pointer.inside = true;
      this.stir();
    };
    const lifted = (event: TouchEvent) => {
      if (!event.touches.length) this.finger = -performance.now();
      this.stir();
    };
    listen(window, "touchstart", finger);
    listen(window, "touchmove", finger);
    listen(window, "touchend", lifted);
    listen(window, "touchcancel", lifted);

    // The theme can change without the control on this page: the device's own, or another tab.
    const theme = new MutationObserver(() => this.recolour());
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    this.sizes = new ResizeObserver(this.wake);
    this.sizes.observe(layer);
    this.cleanup.push(
      () => theme.disconnect(),
      () => this.sizes.disconnect()
    );
    // The drawings keep clear of the text, whose size changes when its fonts arrive.
    let alive = true;
    this.cleanup.push(() => (alive = false));
    void document.fonts?.ready.then(() => {
      if (!alive) return;
      this.scenes.clear();
      this.wake();
    });
    this.resize();
  }

  /** Adds a drawing; the returned function takes it out again. */
  add(drawing: Drawing): () => void {
    this.drawings.add(drawing);
    if (drawing.element) this.sizes.observe(drawing.element);
    this.wake();
    return () => {
      this.drawings.delete(drawing);
      this.scenes.delete(drawing);
      if (drawing.element) this.sizes.unobserve(drawing.element);
      // They fly to and from the cards of the page, which go with its drawings.
      this.flights = [];
      if (this.current === drawing) this.current = null;
      this.wake();
    };
  }

  /** Runs `follower` before every frame; the returned function stops it. */
  follow(follower: Follower): () => void {
    this.followers.add(follower);
    this.wake();
    return () => this.followers.delete(follower);
  }

  destroy() {
    cancelAnimationFrame(this.request);
    this.request = -1;
    for (const undo of this.cleanup) undo();
    this.canvas.removeAttribute("style");
  }

  readonly wake = () => {
    if (this.request || this.held || this.pinned || document.hidden) return;
    this.request = requestAnimationFrame(this.frame);
  };

  /** On a page for reading the margins are painted once; neither scrolling nor the pointer moves them. */
  setStill(still: boolean) {
    this.still = still;
  }

  /** The page or the pointer moved; that is nothing to a page that stands still. */
  private readonly stir = () => {
    if (this.current?.pageDraws) return;
    if (this.still && this.current === this.rest && this.pick() === this.rest) return;
    this.wake();
  };

  /** Lays the drawing out again: its content changed, not its size. */
  relay(drawing: Drawing) {
    this.scenes.delete(drawing);
    this.wake();
  }

  shows(drawing: Drawing) {
    return this.current === drawing;
  }

  /* ---- light and movement a drawing or a card can ask for ---- */

  /** Sends light along the lines, one after another; each end point stays lit for `stay` ms. */
  pulse(path: readonly (readonly [number, number])[], options: Pulse = {}) {
    if (!this.current) return;
    const { gap = 420, duration = 420, stay = 900 } = options;
    const now = performance.now();
    path.forEach(([a, b], index) =>
      this.running.push({
        a,
        b,
        // Under reduced motion all the lines are lit at once.
        from: this.reduced ? now : now + index * gap,
        duration,
        stay,
        until: 0,
        drawing: this.current!,
      })
    );
    this.wake();
  }

  lightPoint(index: number, forMs: number) {
    this.points[index].litUntil = performance.now() + forMs;
    this.wake();
  }

  clearLight() {
    this.lights.clear();
    this.running = [];
    for (const point of this.points) point.litUntil = 0;
    this.wake();
  }

  /** Sends sparks from a box on the screen to a point, or to a place that may move. */
  fly(
    from: { left: number; top: number; width: number; height: number },
    to: Flight["to"],
    count = 30,
    delay = 0
  ) {
    if (this.reduced) return;
    const { next } = this.random;
    const now = performance.now();
    for (let i = 0; i < count; i++)
      this.flights.push({
        x: from.left + next() * from.width,
        y: from.top + next() * from.height,
        to,
        from: now + delay + i * 13,
        duration: 760 + next() * 280,
        bend: (next() - 0.5) * 160,
      });
    this.wake();
  }

  /** Shakes the points from `first` on, so that a new picture forms out of the old one. */
  scatter(force: number, first = 0) {
    if (this.reduced) return;
    const { next } = this.random;
    for (const point of this.points.slice(first)) {
      point.vx += (next() - 0.5) * force;
      point.vy += (next() - 0.5) * force;
    }
    this.wake();
  }

  /* ---- the light and dark turn ---- */

  /** Where the visible points are: x, y and radius. */
  visiblePoints(): [number, number, number][] {
    if (!this.paints) return [];
    return this.points
      .filter((point) => point.alpha > 0.12 && point.radius > 1.3)
      .map((point) => [point.x, point.y, point.radius]);
  }

  /** The lines that show between those points: the x and y of both ends. */
  visibleLines(): [number, number, number, number][] {
    const reach = this.current && this.scenes.get(this.current)?.layout.reach;
    if (!reach || !this.paints) return [];
    const lines: [number, number, number, number][] = [];
    for (const link of this.links.values()) {
      const a = this.points[link.a];
      const b = this.points[link.b];
      if (link.value > 0.2 && a.alpha > 0.12 && b.alpha > 0.12 && this.strength(link, reach) > 0.02)
        lines.push([a.x, a.y, b.x, b.y]);
    }
    return lines;
  }

  /** Takes the new theme and paints at once, for a picture of the page that needs it now. */
  repaint() {
    this.recolour();
    if (this.reduced) return;
    cancelAnimationFrame(this.request);
    this.request = 0;
    this.frame(performance.now());
  }

  /** Stands still until `release()`. */
  hold() {
    this.held = true;
    cancelAnimationFrame(this.request);
    this.request = 0;
  }

  release() {
    this.held = false;
    this.wake();
  }

  /** Shows the points again where the page has drawn them by itself, to fly on from there. */
  takeBack() {
    const drawing = this.current;
    if (!drawing?.pageDraws) return;
    const now = performance.now();
    this.scenes.delete(drawing);
    this.paint(now);
    drawing.giveBack?.();
    this.paint(now);
  }

  /** Keeps the picture where it stands in the window, whatever the page does, until `unpin()`. */
  pin() {
    this.pinned = true;
    cancelAnimationFrame(this.request);
    this.request = 0;
    this.fix();
  }

  unpin() {
    this.pinned = false;
    this.wake();
  }

  /* ---- drawing helpers ---- */

  /** A name beside a point, on a soft edge of the page's own colour so that no line cuts it. */
  label(text: string, x: number, y: number, alpha: number, style: LabelStyle = {}) {
    if (alpha < 0.02) return;
    const { ctx, palette } = this;
    ctx.font = `${style.strong ? 600 : 500} ${style.size ?? 15}px ${this.font}`;
    ctx.textAlign = "center";
    ctx.lineJoin = "round";
    ctx.lineWidth = 7;
    ctx.strokeStyle = rgba(palette.ground, alpha * 0.9);
    ctx.strokeText(text, x, y);
    ctx.fillStyle = rgba(palette.ink, alpha);
    ctx.fillText(text, x, y);
  }

  disc(x: number, y: number, radius: number, colour: string) {
    this.ctx.fillStyle = colour;
    this.ctx.beginPath();
    this.ctx.arc(x, y, radius, 0, TAU);
    this.ctx.fill();
  }

  /** The width beside the page's text, on each side. */
  get sideMargin() {
    return parseFloat(getComputedStyle(this.layer).paddingLeft) || 0;
  }

  /** How strongly the pointer pushes near a place, 0 to 1. */
  push(x: number, y: number, reach: number) {
    const distance = Math.hypot(x - this.pointer.x, y - this.pointer.y);
    return distance < reach ? (1 - distance / reach) * this.pointer.push : 0;
  }

  /* ---- inside ---- */

  private readPalette(): Palette {
    const style = getComputedStyle(this.canvas);
    this.font = style.fontFamily;
    const channels = (name: string) =>
      style.getPropertyValue(name).split(",").map(Number) as unknown as Channels;
    // The canvas gives any colour back as #rrggbb, whatever way the token is written.
    this.ctx.fillStyle = style.getPropertyValue("--exo-phosphor").trim();
    const hex = String(this.ctx.fillStyle);
    const phosphor = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
    const amber = channels("--amber-rgb");
    return {
      ink: channels("--ink-rgb"),
      amber,
      ground: channels("--ground-rgb"),
      // In dark the two ambers are the same. In light this is a gold that a solid drawing needs:
      // the text amber looks brown when it fills whole points.
      gold: phosphor.map((value, i) => Math.round(value * 0.8 + amber[i] * 0.2)) as never,
      phosphor: phosphor as never,
      light: document.documentElement.getAttribute("data-theme") === "light",
    };
  }

  private recolour() {
    const before = this.palette.light;
    this.palette = this.readPalette();
    if (before === this.palette.light) return;
    // A solid drawing sizes its points by theme. Its points are in place already, so they take
    // the new size at once instead of growing into it.
    for (const drawing of this.drawings) if (drawing.solid) this.scenes.delete(drawing);
    if (this.current?.solid) {
      const targets = this.scene(this.current, this.boxOf(this.current)).layout.targets;
      this.points.forEach((point, i) => {
        point.radius = targets[i].radius;
        point.lit = targets[i].lit;
      });
    }
    this.wake();
  }

  private resize() {
    const barMoved =
      this.touch &&
      this.canvas.width > 0 &&
      this.width === innerWidth &&
      Math.abs(innerHeight - this.height) < ADDRESS_BAR;
    if (barMoved) return this.wake();
    this.width = innerWidth;
    this.height = innerHeight;
    this.ratio = Math.min(2, devicePixelRatio || 1);
    this.margin = this.inPage ? Math.round(this.height * 0.16) : 0;
    this.canvas.width = Math.round(this.width * this.ratio);
    this.canvas.height = Math.round((this.height + 2 * this.margin) * this.ratio);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height + 2 * this.margin}px`;
    this.placedInPage = null;
    this.scenes.clear();
    this.wake();
  }

  private boxOf(drawing: Drawing) {
    return drawing.element?.getBoundingClientRect() ?? new DOMRect(0, 0, this.width, this.height);
  }

  private scene(drawing: Drawing, box: DOMRect): Scene {
    const known = this.scenes.get(drawing);
    if (known && known.width === box.width && known.height === box.height) return known;
    const layout = drawing.lay(box.width, box.height);
    const scene = { layout, width: box.width, height: box.height };
    this.scenes.set(drawing, scene);
    return scene;
  }

  /** The drawing that fills most of the window, once it shows enough of itself. */
  private pick(): Drawing {
    let best = this.rest;
    let bestSeen = 0;
    for (const drawing of this.drawings) {
      if (drawing.away) continue;
      const box = drawing.element!.getBoundingClientRect();
      const seen = Math.min(box.bottom, this.height) - Math.max(box.top, 0);
      const enough = drawing.enough ?? Math.min(this.height * 0.2, box.height * 0.45);
      if (seen > enough && seen > bestSeen) {
        bestSeen = seen;
        best = drawing;
      }
    }
    return best;
  }

  /** The canvas stands in the window and not in the page. */
  private fix() {
    this.placedInPage = false;
    this.canvas.style.position = "fixed";
    this.canvas.style.top = `${-this.margin}px`;
    this.canvas.style.transform = "";
  }

  private place(drawing: Drawing) {
    if (!this.inPage) return;
    let inPage = drawing.element !== null;
    if (drawing.sticksIn) {
      const box = drawing.sticksIn.getBoundingClientRect();
      inPage = !(box.top <= 0 && box.bottom >= this.height);
    }
    if (!inPage && this.placedInPage !== false) this.fix();
    if (inPage && this.placedInPage !== true) {
      this.placedInPage = true;
      this.canvas.style.position = "absolute";
      this.canvas.style.top = "0";
    }
    if (inPage) {
      const y = -this.layer.getBoundingClientRect().top - this.margin;
      this.canvas.style.transform = `translate3d(0, ${y}px, 0)`;
    }
  }

  /** With no finger down, the light walks over what is being scrolled past, and then leaves. */
  private walkLight(drawing: Drawing, box: DOMRect, time: number) {
    if (!this.touch || this.finger > 0) return;
    const moved = this.walk.scroll < 0 ? 0 : Math.abs(scrollY - this.walk.scroll);
    this.walk.scroll = scrollY;
    if (this.finger < 0 && time + this.finger < 520 && moved < 1) return;
    if (moved > 1) this.walk.movedAt = time;
    if (!this.walk.movedAt || time - this.walk.movedAt > 420) {
      this.pointer.inside = false;
      return;
    }
    const through = drawing.element
      ? clamp01((this.height - box.top) / (this.height + box.height))
      : 0.5;
    const across = 0.5 - 0.5 * Math.cos(through * TAU * 1.5);
    const x = box.left + box.width * (0.1 + 0.8 * across);
    const y = drawing.element
      ? box.top + Math.min(box.height, this.height) * (0.32 + 0.36 * through)
      : this.height * 0.42;
    if (!this.pointer.inside) {
      this.walk.x = x;
      this.walk.y = y;
    }
    this.walk.x += (x - this.walk.x) * 0.16;
    this.walk.y += (y - this.walk.y) * 0.3;
    this.pointer.x = this.walk.x;
    this.pointer.y = this.walk.y;
    this.pointer.inside = true;
  }

  private readonly frame = (time: number) => {
    this.request = 0;
    if (document.hidden || !this.width) return;
    if (this.paint(time)) this.wake();
  };

  /** The lines of the last layout fade out, and those of the new one fade in. */
  private relink(links: readonly Link[]) {
    for (const link of this.links.values()) link.goal = 0;
    for (const [a, b, weight] of links) {
      const key = this.key(a, b);
      const known = this.links.get(key);
      if (known) known.goal = weight;
      else this.links.set(key, { a, b, value: 0, goal: weight });
    }
  }

  private key(a: number, b: number) {
    return Math.min(a, b) * this.count + Math.max(a, b);
  }

  /** How dark a line is by itself: it fades out as its points part, and with either of them. */
  private strength(link: LiveLink, reach: number) {
    const a = this.points[link.a];
    const b = this.points[link.b];
    const length = Math.hypot(a.x - b.x, a.y - b.y);
    return link.value * clamp01(2 - length / reach) * Math.min(a.alpha * 1.6, b.alpha * 1.6, 1);
  }

  /** Paints one frame. Returns true while anything still moves. */
  private paint(time: number): boolean {
    const { ctx, points, pointer, palette } = this;
    let busy = false;
    for (const follower of this.followers) busy = follower(time) || busy;

    const drawing = this.pick();
    const box = this.boxOf(drawing);
    const changed = drawing !== this.current;
    const before = this.scenes.get(drawing);
    const { layout } = this.scene(drawing, box);
    if (changed || layout !== before?.layout) {
      if (changed) {
        this.lights.clear();
        this.running = [];
        points.forEach((point, i) => {
          point.litUntil = 0;
          point.leavesAt = this.reduced ? 0 : time + (drawing.hold?.(i) ?? point.seed * 260);
        });
      } else for (const point of points) point.leavesAt = 0;
      this.relink(layout.links);
      this.lastTop = box.top;
      this.lastShift = 0;
      this.current = drawing;
      if (changed) drawing.enter?.();
    }
    this.walkLight(drawing, box, time);

    const targets = layout.targets;
    const shift = drawing.shift?.() ?? NO_SHIFT;
    const left = box.left + shift.x;
    const top = box.top;
    const scrolled = top - this.lastTop;
    this.lastTop = top;
    const slid = this.inPage ? shift.x - this.lastShift : 0;
    this.lastShift = shift.x;
    const frame: Frame = {
      ctx,
      time,
      left,
      top,
      width: box.width,
      height: box.height,
      targets,
    };
    const alive = drawing.live?.(frame) ?? false;
    busy = (alive && !this.reduced) || busy;

    this.place(drawing);
    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, this.margin * this.ratio);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, -this.margin, this.width, this.height + 2 * this.margin);
    ctx.globalAlpha = shift.alpha;

    /* where every point is now */
    const placed = this.reduced || drawing.pageDraws;
    this.paints = false;
    let speed = 0;
    for (let i = 0; i < this.count; i++) {
      const point = points[i];
      const target = targets[i];
      point.y += scrolled;
      point.x += slid;
      if (point.alpha > 0.015) this.paints = true;
      if (point.leavesAt > time && !placed) {
        busy = true;
        continue;
      }
      const lit = point.litUntil > time ? 1 : target.lit;
      if (placed) {
        point.x = left + target.x;
        point.y = top + target.y;
        point.vx = point.vy = 0;
        point.radius = target.radius;
        point.alpha = target.alpha;
        point.lit = lit;
        continue;
      }
      let pushX = 0;
      let pushY = 0;
      if (pointer.push > 0.02 && drawing.pointerPushes && target.alpha > 0.5) {
        const dx = left + target.x - pointer.x;
        const dy = top + target.y - pointer.y;
        const distance = Math.hypot(dx, dy) || 1;
        if (distance < 120) {
          const force = (1 - distance / 120) ** 2 * pointer.push * 7;
          pushX = (dx / distance) * force;
          pushY = (dy / distance) * force;
        }
      }
      const pull = drawing.spring?.pull ?? point.pull;
      const damping = drawing.spring?.damping ?? 0.795;
      point.vx = (point.vx + (left + target.x + pushX - point.x) * pull) * damping;
      point.vy = (point.vy + (top + target.y + pushY - point.y) * pull) * damping;
      point.x += point.vx;
      point.y += point.vy;
      point.radius += (target.radius - point.radius) * 0.1;
      // On a page for reading a point that goes out does so where it is, not on its way over the text.
      const pace = this.still && target.alpha === 0 ? 0.3 : 0.085;
      point.alpha += (target.alpha - point.alpha) * pace;
      point.lit += (lit - point.lit) * 0.1;
      if (point.alpha > 0.01 || target.alpha > 0.01)
        speed = Math.max(
          speed,
          Math.abs(point.vx),
          Math.abs(point.vy),
          Math.abs(target.alpha - point.alpha) * 4,
          Math.abs(target.radius - point.radius),
          Math.abs(lit - point.lit) * 4,
          Math.abs(left + target.x - point.x) * 0.1,
          Math.abs(top + target.y - point.y) * 0.1
        );
    }
    busy = speed > STILL || busy;
    if (drawing.pageDraws) {
      this.paints = false;
      for (const link of this.links.values()) link.value = link.goal;
      return false;
    }

    /* a faint warm light behind a solid drawing on a light ground */
    const warm = palette.light && drawing.solid ? 1 : 0;
    this.warmth += (warm - this.warmth) * (this.reduced ? 1 : 0.07);
    busy = Math.abs(warm - this.warmth) > 0.01 || busy;
    if (warm && this.warmth > 0.02) {
      const x = left + box.width / 2;
      const y = top + box.height / 2;
      const reach = Math.max(box.height * 0.86, 190);
      const glow = ctx.createRadialGradient(x, y, 0, x, y, reach);
      glow.addColorStop(0, rgba(palette.phosphor, 0.085 * this.warmth));
      glow.addColorStop(0.5, rgba(palette.phosphor, 0.04 * this.warmth));
      glow.addColorStop(1, rgba(palette.phosphor, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(x - reach, y - reach, reach * 2, reach * 2);
    }
    drawing.under?.(frame);

    /* the pointer's light */
    const overRest = !drawing.element && !this.inPage && !this.still;
    const lightGoal = pointer.inside && (drawing.pointerLights || overRest) ? 1 : 0;
    const pushGoal = pointer.inside && drawing.pointerPushes ? 1 : 0;
    const quick = this.reduced ? 1 : 0;
    pointer.light += (lightGoal - pointer.light) * (quick || 0.08);
    pointer.push += (pushGoal - pointer.push) * (quick || 0.09);
    busy =
      Math.abs(lightGoal - pointer.light) > 0.02 ||
      Math.abs(pushGoal - pointer.push) > 0.02 ||
      busy;
    const near = (x: number, y: number) => {
      if (pointer.light < 0.02) return 0;
      const distance = (x - pointer.x) ** 2 + (y - pointer.y) ** 2;
      return distance < 36100 ? (1 - Math.sqrt(distance) / 190) * pointer.light : 0;
    };

    /* lines */
    ctx.lineWidth = 1.1;
    ctx.strokeStyle = rgb(palette.ink);
    for (const [key, link] of this.links) {
      if (this.reduced) link.value = link.goal;
      else link.value += (link.goal - link.value) * (link.goal ? 0.05 : 0.14);
      if (!link.goal && link.value < 0.012) {
        this.links.delete(key);
        continue;
      }
      if (Math.abs(link.goal - link.value) > 0.01) busy = true;
      if (this.lights.has(key)) continue;
      const a = points[link.a];
      const b = points[link.b];
      const alpha =
        this.strength(link, layout.reach) * (1 + 2.4 * near((a.x + b.x) / 2, (a.y + b.y) / 2));
      if (alpha < 0.012) continue;
      // One colour for all lines and their strength as alpha: a colour string per line is slow.
      ctx.globalAlpha = shift.alpha * Math.min(1, alpha);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.globalAlpha = shift.alpha;

    /* lit lines, and light on its way along one */
    ctx.lineWidth = 2.3;
    for (const [key, light] of this.lights) {
      const left = light.until - time;
      const alpha = this.reduced ? Number(left > 0) : clamp01(left / 500);
      if (alpha <= 0 || light.drawing !== drawing) {
        this.lights.delete(key);
        continue;
      }
      if (light.until < Infinity) busy = true;
      this.line(light.a, light.b, alpha * (drawing.lineLight?.(light.a, light.b) ?? 1));
    }
    this.running = this.running.filter((light) => {
      if (light.drawing !== drawing) return false;
      const done = (time - light.from) / light.duration;
      busy = true;
      if (done < 0) return true;
      const a = points[light.a];
      const b = points[light.b];
      if (done >= 1 || this.reduced) {
        const until = time + light.stay;
        this.lights.set(this.key(light.a, light.b), { ...light, until });
        b.litUntil = Math.max(b.litUntil, until);
        if (!this.reduced) b.radius *= 1.7;
        return false;
      }
      const along = easeInOut(done);
      const x = a.x + (b.x - a.x) * along;
      const y = a.y + (b.y - a.y) * along;
      ctx.strokeStyle = rgb(palette.amber);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(x, y);
      ctx.stroke();
      this.disc(x, y, 4.5, rgb(palette.amber));
      return true;
    });

    this.paintPoints(drawing, targets, time, near);

    /* sparks between a card and a point */
    this.flights = this.flights.filter((flight) => {
      const done = (time - flight.from) / flight.duration;
      if (done >= 1) return false;
      busy = true;
      if (done < 0) return true;
      const to = typeof flight.to === "function" ? flight.to() : points[flight.to];
      const t = easeInOut(done);
      const midX = (flight.x + to.x) / 2;
      const midY = (flight.y + to.y) / 2 + flight.bend;
      const x = (1 - t) * (1 - t) * flight.x + 2 * (1 - t) * t * midX + t * t * to.x;
      const y = (1 - t) * (1 - t) * flight.y + 2 * (1 - t) * t * midY + t * t * to.y;
      this.disc(x, y, 2.5, rgba(palette.amber, 0.95 - 0.3 * t));
      return true;
    });

    busy = drawing.over?.(frame) || busy;
    for (const other of this.drawings) {
      if (other === drawing || !other.leave) continue;
      const place = other.element!.getBoundingClientRect();
      busy =
        other.leave({
          ctx,
          time,
          left: place.left,
          top: place.top,
          width: place.width,
          height: place.height,
        }) || busy;
    }
    ctx.globalAlpha = 1;
    return busy;
  }

  /** Points that are not lit first, lit ones after them, so that a lit point is always on top. */
  private paintPoints(
    drawing: Drawing,
    targets: Frame["targets"],
    time: number,
    near: (x: number, y: number) => number
  ) {
    const { ctx, points, palette, count } = this;
    const { ink, ground, light } = palette;
    const bright = drawing.solid ? palette.gold : palette.amber;
    const passes = drawing.solid ? 1 : 2;
    for (let pass = 0; pass < passes; pass++)
      for (let n = 0; n < count; n++) {
        const i = drawing.firstOnTop ? count - 1 - n : n;
        const point = points[i];
        if (passes === 2) {
          const onTop = targets[i].radius > 4 || point.lit > 0.5 || point.litUntil > time;
          if (onTop !== (pass === 1)) continue;
        }
        if (
          point.alpha < 0.015 ||
          point.y < -20 - this.margin ||
          point.y > this.height + 20 + this.margin
        )
          continue;
        const glow = near(point.x, point.y);
        const lit = drawing.solid
          ? Math.max(point.lit, point.alpha > 0.5 ? glow * glow * 0.42 : 0)
          : light
            ? Math.max(point.lit, glow * 0.55)
            : point.lit;
        const alpha = Math.min(1, point.alpha + lit * 0.6 + (point.alpha > 0.05 ? glow * 0.7 : 0));
        // Mixed with the ground instead of see-through, so that lines end inside the point.
        const mixed = ink.map(
          (value, c) => (ground[c] + (value + (bright[c] - value) * lit - ground[c]) * alpha) | 0
        );
        const grow = point.alpha > 0.05 && point.radius < 5 ? glow * 1.3 : 0;
        this.disc(point.x, point.y, Math.max(0.3, point.radius + grow), rgb(mixed));
        if (lit > 0.6 && point.radius > 4 && !drawing.solid) {
          ctx.fillStyle = rgba(bright, (light ? 0.17 : 0.16) * lit);
          ctx.beginPath();
          ctx.arc(point.x, point.y, point.radius * 2.3, 0, TAU);
          ctx.fill();
        }
      }
  }

  private line(from: number, to: number, alpha: number) {
    const { ctx, points } = this;
    ctx.strokeStyle = rgba(this.palette.amber, alpha);
    ctx.beginPath();
    ctx.moveTo(points[from].x, points[from].y);
    ctx.lineTo(points[to].x, points[to].y);
    ctx.stroke();
  }
}

const NO_SHIFT = { x: 0, alpha: 1 };

export const rgb = (channels: readonly number[]) => `rgb(${channels.join(",")})`;
export const rgba = (channels: readonly number[], alpha: number) =>
  `rgba(${channels.join(",")},${alpha.toFixed(3)})`;
