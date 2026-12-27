/**
 * The light and dark turn: the page turns inside out. Every letter, icon, card and line opens
 * from its own middle until the shapes meet; the turn spreads from the control that was pressed,
 * and the way back to light is the same film in reverse.
 *
 * The browser keeps a picture of the page before and after (View Transitions), and the dark one
 * is always on top, cut to a path of a few hundred rounded boxes. One path has the same commands
 * in every key frame, so the browser moves all boxes at once.
 */

/** A canvas on the page: it must be in the new theme before the browser takes its picture. */
export type ThemeTurnParticipant = {
  /** Points that turn on their own: x, y and radius in the window. */
  visiblePoints(): [number, number, number][];
  repaint(): void;
  /** Stands still while the pictures move. */
  hold(): void;
  release(): void;
};

const participants = new Set<ThemeTurnParticipant>();

export function joinThemeTurn(participant: ThemeTurnParticipant): () => void {
  participants.add(participant);
  return () => participants.delete(participant);
}

type Point = { x: number; y: number };
type Edges = { left: number; top: number; right: number; bottom: number };
type Box = Edges & { width: number; height: number };
/** What a shape is drawn from; each kind opens in its own way. */
type Kind = "letter" | "word" | "ground" | "line" | "point";
type Part = {
  kind: Kind;
  x: number;
  y: number;
  width: number;
  height: number;
  corner: number;
  delay: number;
};

const PHONE_WIDTH = 700;
/** More shapes than this and a frame comes late. */
const MOST_PARTS = 270;

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const easeOut = (t: number) => 1 - (1 - t) ** 3;
const smooth = (t: number) => t * t * (3 - 2 * t);
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const fixed = (value: number) => value.toFixed(1);

/** A rounded box around a middle; `hole` runs the other way round, which cuts it out. */
function box(
  x: number,
  y: number,
  width: number,
  height: number,
  corner: number,
  hole = false
): string {
  const w = Math.max(width, 0.3);
  const h = Math.max(height, 0.3);
  const r = Math.max(0.1, Math.min(corner, w / 2, h / 2));
  const across = w - 2 * r;
  const down = h - 2 * r;
  const p = fixed(r);
  const n = fixed(-r);
  const start = `M${fixed(x - w / 2 + r)} ${fixed(y - h / 2)}`;
  return hole
    ? `${start}q${n} 0 ${n} ${p}v${fixed(down)}q0 ${p} ${p} ${p}h${fixed(across)}q${p} 0 ${p} ${n}v${fixed(-down)}q0 ${n} ${n} ${n}z`
    : `${start}h${fixed(across)}q${p} 0 ${p} ${p}v${fixed(down)}q0 ${p} ${n} ${p}h${fixed(-across)}q${n} 0 ${n} ${n}v${fixed(-down)}q0 ${n} ${p} ${n}z`;
}

/** The alpha of a computed colour: `rgb(...)` has none, `rgba(...)` and `color(... / a)` do. */
function alphaOf(colour: string) {
  if (colour === "transparent") return 0;
  if (!/^rgba|\//.test(colour)) return 1;
  return Number(/([\d.]+)\)$/.exec(colour)?.[1] ?? 1);
}

const visible = (element: Element) =>
  element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true;

function* textNodes(): Generator<{ node: Text; parent: HTMLElement }> {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (!parent || !node.data.trim() || /^(SCRIPT|STYLE|TITLE|NOSCRIPT)$/.test(parent.tagName))
      continue;
    yield { node, parent };
  }
}

/** Whole lines, buttons and cards: few shapes, so that a phone keeps every frame on time. */
function phoneFilm(from: Point): (t: number) => string {
  const [width, height] = [innerWidth, innerHeight];
  const far = farthestCorner(from);
  const inside = (r: Box) =>
    r.width > 6 &&
    r.height > 6 &&
    r.bottom > 4 &&
    r.top < height - 4 &&
    r.right > 4 &&
    r.left < width - 4;
  const parts: Part[] = [];
  const add = (r: Edges, corner: number, kind: Kind) => {
    const left = Math.max(r.left, -8);
    const top = Math.max(r.top, -8);
    const right = Math.min(r.right, width + 8);
    const bottom = Math.min(r.bottom, height + 8);
    if (right - left <= 4 || bottom - top <= 4) return;
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    const delay = (Math.hypot(x - from.x, y - from.y) / far) * 0.22;
    parts.push({ kind, x, y, width: right - left, height: bottom - top, corner, delay });
  };

  const lines: Edges[] = [];
  const range = document.createRange();
  for (const { node, parent } of textNodes()) {
    if (!inside(parent.getBoundingClientRect()) || !visible(parent)) continue;
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (!inside(r)) continue;
      const line = lines.find(
        (other) =>
          Math.abs(other.top - r.top) < 7 && r.left - other.right < 26 && other.left - r.right < 26
      );
      if (line) {
        line.left = Math.min(line.left, r.left);
        line.right = Math.max(line.right, r.right);
        line.top = Math.min(line.top, r.top);
        line.bottom = Math.max(line.bottom, r.bottom);
      } else lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
  }
  // A drawing this wide and low is lettering, as the wordmark is.
  for (const drawn of document.querySelectorAll("svg")) {
    const r = drawn.getBoundingClientRect();
    if (inside(r) && r.width > 60 && r.width > 3 * r.height && visible(drawn)) lines.unshift(r);
  }
  for (const r of lines.slice(0, 34))
    add(
      { left: r.left - 6, right: r.right + 6, top: r.top - 1, bottom: r.bottom + 1 },
      (r.bottom - r.top) / 2,
      "word"
    );

  const grounds: { box: Box; corner: number }[] = [];
  for (const element of document.body.querySelectorAll(
    "button,a,article,section,li,div,img,input,form,header"
  )) {
    const r = element.getBoundingClientRect();
    if (!inside(r) || r.width * r.height > width * height * 0.5 || r.width < 34 || r.height < 30)
      continue;
    const style = getComputedStyle(element);
    const edged =
      alphaOf(style.borderTopColor) > 0.03 &&
      parseFloat(style.borderTopWidth) > 0 &&
      parseFloat(style.borderLeftWidth) > 0;
    if ((alphaOf(style.backgroundColor) > 0.03 || edged) && visible(element))
      grounds.push({ box: r, corner: parseFloat(style.borderTopLeftRadius) || 4 });
  }
  largestFirst(grounds)
    .slice(0, 14)
    .forEach(({ box: r, corner }) => add(r, Math.min(corner, r.height / 2), "ground"));

  return (t) => {
    const page = smooth(clamp01((t - 0.42) / 0.58));
    let path = box(
      width / 2,
      height / 2,
      (width + 60) * page,
      (height + 60) * page,
      Math.min(width, height) * 0.5 * (1 - page) + 20
    );
    for (const part of parts) {
      const late = part.delay + (part.kind === "ground" ? 0.1 : 0);
      const open = smooth(clamp01((t - late) / 0.4));
      const side = Math.min(part.width, part.height);
      const start = side * easeOut(clamp01((t - late) / 0.1));
      const grow = (part.kind === "word" ? 46 : 64) * clamp01((t - part.delay - 0.34) / 0.5) ** 2;
      const w = start + (part.width - start) * open + grow * 2;
      const h = start + (part.height - start) * open + grow * 2;
      const corner = (Math.min(w, h) / 2) * (1 - open) + (part.corner + grow * 0.8) * open;
      path += box(part.x, part.y, w, h, corner);
    }
    return path;
  };
}

/** Letters of what is large, words of the rest, and lines where there is a lot of text. */
function wideFilm(from: Point): (t: number) => string {
  const [width, height] = [innerWidth, innerHeight];
  const far = farthestCorner(from);
  const inside = (r: Box) =>
    r.width > 1 &&
    r.height > 1 &&
    r.bottom > 2 &&
    r.top < height - 2 &&
    r.right > 2 &&
    r.left < width - 2;
  const parts: Part[] = [];
  const add = (kind: Kind, r: Box, corner: number, more = 2) => {
    if (!inside(r)) return;
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const delay = (Math.hypot(x - from.x, y - from.y) / far) * 0.2;
    parts.push({ kind, x, y, width: r.width + more, height: r.height + more, corner, delay });
  };

  const texts: { node: Text; size: number; lines: Box[]; clip: Edges | null }[] = [];
  const range = document.createRange();
  let words = 0;
  for (const { node, parent } of textNodes()) {
    if (!inside(parent.getBoundingClientRect()) || !visible(parent)) continue;
    range.selectNodeContents(node);
    const clip = clipOf(parent);
    const lines = [...range.getClientRects()].map((r) => cut(r, clip)).filter(inside);
    if (!lines.length) continue;
    texts.push({ node, size: parseFloat(getComputedStyle(parent).fontSize), lines, clip });
    words += node.data.trim().split(/\s+/).length;
  }
  const large = (text: { size: number }) => text.size >= 32;
  const letters = texts.filter(large).reduce((sum, text) => sum + text.node.data.length, 0) <= 90;
  const each = (text: (typeof texts)[number], pattern: RegExp) => {
    for (const match of text.node.data.matchAll(pattern)) {
      range.setStart(text.node, match.index);
      range.setEnd(text.node, match.index + match[0].length);
      const r = cut(range.getBoundingClientRect(), text.clip);
      add(large(text) ? "letter" : "word", r, 5, 0);
    }
  };
  for (const text of texts) {
    if (large(text) && letters) each(text, /\S/g);
    else if (large(text) || words < 96) each(text, /\S+/g);
    else for (const line of text.lines) add("word", line, 6);
  }

  for (const element of document.querySelectorAll("svg,img,canvas,video")) {
    const r = element.getBoundingClientRect();
    if (r.width > 7 && r.width * r.height < width * height * 0.2 && inside(r) && visible(element))
      add("word", r, Math.min(r.width, r.height) * 0.3);
  }
  const grounds: { box: Box; corner: number }[] = [];
  const thin: Box[] = [];
  for (const element of document.body.querySelectorAll("*")) {
    if ((element as SVGElement).ownerSVGElement) continue;
    const r = element.getBoundingClientRect();
    if (!inside(r) || r.width * r.height > width * height * 0.62) continue;
    const style = getComputedStyle(element);
    const top = parseFloat(style.borderTopWidth) > 0 && alphaOf(style.borderTopColor) > 0.03;
    const left = parseFloat(style.borderLeftWidth) > 0 && alphaOf(style.borderLeftColor) > 0.03;
    const filled = alphaOf(style.backgroundColor) > 0.03 || style.backgroundImage !== "none";
    if (!filled && !top) continue;
    if (!visible(element)) continue;
    if (filled || (top && left)) {
      if (r.height < 5 || r.width < 5) thin.push(r);
      else grounds.push({ box: r, corner: parseFloat(style.borderTopLeftRadius) || 0 });
    } else thin.push(new DOMRect(r.left, r.top - 1, r.width, 3));
  }
  largestFirst(grounds)
    .slice(0, 64)
    .forEach(({ box: r, corner }) =>
      add("ground", r, Math.min(corner, r.height / 2, r.width / 2) || 3, 3)
    );
  for (const r of thin.slice(0, 26)) add("line", r, 1, 0);

  const points = [...participants]
    .flatMap((participant) => participant.visiblePoints())
    .filter(([x, y]) => x > 0 && x < width && y > 0 && y < height);
  const step = Math.max(1, Math.ceil(points.length / 44));
  points.forEach(([x, y, radius], i) => {
    if (i % step) return;
    const side = radius * 2 + 4;
    const delay = (Math.hypot(x - from.x, y - from.y) / far) * 0.2;
    parts.push({ kind: "point", x, y, width: side, height: side, corner: 99, delay });
  });
  parts.splice(MOST_PARTS);

  return (t) => {
    const page = 1 - easeInOut(clamp01((t - 0.36) / 0.64));
    // The page turns from its edges inwards: everything, less a hole that closes.
    let path =
      `M-4 -4h${width + 8}v${height + 8}h${-width - 8}z` +
      box(
        width / 2,
        height / 2,
        (width + 8) * page,
        (height + 8) * page,
        Math.min(width, height) * 0.5 * Math.min(1, 0.03 + (1 - page) * 2.4),
        true
      );
    for (const part of parts) {
      const { x, y, delay } = part;
      const side = Math.min(part.width, part.height);
      if (part.kind === "ground") {
        const open = easeInOut(clamp01((t - 0.12 - delay) / 0.46));
        const start = side * 0.5 * easeOut(clamp01((t - 0.1 - delay) / 0.12));
        const w = start + (part.width - start) * open;
        const h = start + (part.height - start) * open;
        path += box(x, y, w, h, (Math.min(w, h) / 2) * (1 - open) + part.corner * open);
      } else if (part.kind === "line") {
        const open = easeInOut(clamp01((t - 0.06 - delay) / 0.44));
        path += box(x, y, part.width * open, part.height * Math.min(1, open * 9), 1);
      } else {
        const point = part.kind === "point";
        const letter = part.kind === "letter";
        const start = side * (point ? 1 : 0.86) * easeOut(clamp01((t - delay) / 0.17));
        const swell = clamp01((t - 0.2 - delay) / 0.6);
        const grow =
          (point ? 30 : letter ? 26 : 13) * smooth(swell) +
          (point ? 0 : letter ? 4 : 2.5) * clamp01((t - delay - 0.08) / 0.2);
        const open = easeInOut(clamp01((t - delay - 0.04) / 0.27));
        const w = start + (part.width - start) * open + grow * 2;
        const h = start + (part.height - start) * open + grow * 2;
        const corner = letter ? Math.min(w, h) * 0.42 : part.height * 0.5 + grow;
        path += box(x, y, w, h, (Math.min(w, h) / 2) * (1 - open) + corner * open);
      }
    }
    return path;
  };
}

function farthestCorner(from: Point) {
  return Math.hypot(Math.max(from.x, innerWidth - from.x), Math.max(from.y, innerHeight - from.y));
}

function largestFirst<T extends { box: Box }>(items: T[]): T[] {
  return items.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
}

/** The nearest box that cuts the element's text off, if one does. */
function clipOf(element: Element): Edges | null {
  let current: Element | null = element;
  for (let i = 0; current && i < 5; i++, current = current.parentElement)
    if (getComputedStyle(current).overflowX !== "visible") return current.getBoundingClientRect();
  return null;
}

function cut(r: Box, clip: Edges | null): Box {
  if (!clip) return r;
  const left = Math.max(r.left, clip.left);
  const top = Math.max(r.top, clip.top);
  const right = Math.min(r.right, clip.right);
  const bottom = Math.min(r.bottom, clip.bottom);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/** The style that shows the film, for as long as the turn runs. */
function filmStyle(toDark: boolean, from: Point): string {
  const phone = innerWidth < PHONE_WIDTH;
  const film = phone ? phoneFilm(from) : wideFilm(from);
  const steps = phone ? 12 : 10;
  let frames = "";
  for (let i = 0; i <= steps; i++) {
    const t = toDark ? i / steps : 1 - i / steps;
    frames += `${((i * 100) / steps).toFixed(2)}%{clip-path:path("${film(t)}")}`;
  }
  const [dark, light] = toDark ? ["new", "old"] : ["old", "new"];
  const seconds = phone ? 0.56 : 0.7;
  return (
    `::view-transition-group(root){animation:none!important}` +
    `::view-transition-${light}(root){animation:none!important;mix-blend-mode:normal;opacity:1}` +
    `::view-transition-${dark}(root){z-index:2!important;mix-blend-mode:normal;opacity:1;` +
    `animation:exoThemeTurn ${seconds}s linear both!important}` +
    `@keyframes exoThemeTurn{${frames}}`
  );
}

let turning = false;

/**
 * Applies a theme with the turn, which starts at `from`. `apply` sets the theme on the page.
 * Without view transitions, under reduced motion, or while a turn still runs, it switches at once.
 */
export function turnTheme(toDark: boolean, from: Point, apply: () => void) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (still || turning || !document.startViewTransition) return apply();
  const style = document.createElement("style");
  style.textContent = filmStyle(toDark, from);
  document.head.append(style);
  turning = true;
  const transition = document.startViewTransition(() => {
    apply();
    for (const participant of participants) participant.repaint();
  });
  transition.ready.then(
    () => participants.forEach((participant) => participant.hold()),
    // The browser may skip the pictures, as for a hidden tab; the theme is applied either way.
    () => {}
  );
  void transition.finished.finally(() => {
    turning = false;
    style.remove();
    for (const participant of participants) participant.release();
  });
}
