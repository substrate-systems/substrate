"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { useAliveGraph, type AliveEvent } from "./AliveGraph";
import { TAP_MOUSE_QUIET_MS, TAP_MS } from "./alive-engine";
import { buildFieldLayout } from "./flow-field-layout";
import phoneStyles from "./phone.module.css";
import { FlowWebDrawing } from "./point-field/drawings/flow-web";
import { usePointField } from "./point-field/PointFieldProvider";
import { joinThemeTurn } from "./theme-turn";
import styles from "./FlowField.module.css";

/**
 * live: a step waits for the person · hold: the page waits, and the web is still · wave: a light
 * runs through the web once, then it is live · go: connecting · done: connected · stop: nothing
 * comes of this page, and the web is still.
 */
export type FieldKind = "live" | "hold" | "wave" | "go" | "done" | "stop";

/**
 * While a step waits, a light walks through the web about once a second and new links grow, as
 * the design has it. Set this to false and nothing in the background moves until something happens.
 */
const LIGHT_WALKS_AT_REST = true;

// The design's pacing (evermatter-landing.html: walk()).
const FIRST_WALK_MS = 700;
const WALK_MS = 1150;
const GROWN_MAX = 14;
const WAVE_MS = 2300;
/** Notes and links keep this far from the page's text, sideways and up or down (px). */
const CLEAR = { x: 30, y: 16 };
/** Over the web, which goes up behind them, the header's parts get more room. */
const HEADER = "[data-field-header]";
const HEADER_CLEAR = { x: 44, y: 26 };
/** The web is drawn for a window this wide, and no larger than this: a wider one gets more notes. */
const WEB_WIDTH = { phone: 390, desktop: 1280 };
const MOST_SCALE = 1.34;
// The Journey board's reach (Journey-Page.dc.html: webTick(), onTap()).
/** How much larger than its note a halo is. */
const HALO = 2.2;
const LIT_REACH = 70; // viewBox units: the closest note within reach takes the light
const WAKE_REACH = 120; // the notes within reach wake

const REDUCED = "(prefers-reduced-motion: reduce)";
const subscribeReduced = (change: () => void) => {
  const query = matchMedia(REDUCED);
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
};
function useReducedMotion() {
  return useSyncExternalStore(
    subscribeReduced,
    () => matchMedia(REDUCED).matches,
    () => false
  );
}

const pick = <T,>(items: readonly T[]) => items[Math.floor(Math.random() * items.length)];
const mark = (element: Element | undefined, name: string, value: string | null) => {
  if (!element || element.getAttribute(name) === value) return;
  if (value === null) element.removeAttribute(name);
  else element.setAttribute(name, value);
};
const seconds = (style: CSSStyleDeclaration, name: string) => {
  const value = style.getPropertyValue(name).trim();
  return value.endsWith("ms") ? parseFloat(value) / 1000 : parseFloat(value) || 0;
};

/** What the page shows over the web: a step's own parts, and anything else marked to be clear. */
const OCCUPIED = "[data-field-clear], [data-field-lines] > *";

/**
 * The web behind a flow page. A light walks the notes and the web grows a link now and then, the
 * pointer lights the closest note, and connecting lights the whole web from the centre. A note or
 * a link that would touch the page's text is left out whole. The shared engine plays the events of
 * a checkout on top.
 */
export function FlowField({
  kind: asked,
  activity,
  onLit,
}: {
  kind: FieldKind;
  activity?: AliveEvent;
  /** Connecting: called once the whole web has lit. */
  onLit?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const id = `field-${useId()}`;
  const reduced = useReducedMotion();
  const [waved, setWaved] = useState(false);
  const kind = asked === "wave" && (waved || reduced) ? "live" : asked;
  useEffect(() => {
    if (asked !== "wave") return;
    const timer = window.setTimeout(() => setWaved(true), WAVE_MS);
    return () => {
      window.clearTimeout(timer);
      setWaved(false);
    };
  }, [asked]);
  const [size, setSize] = useState<{ width: number; height: number; phone: boolean } | null>(null);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      if (!width || !height) return;
      const phone = getComputedStyle(element).getPropertyValue("--field-phone").trim() === "1";
      setSize((old) =>
        old?.width === width && old.height === height && old.phone === phone
          ? old
          : { width, height, phone }
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(() => {
    if (!size) return null;
    const width = size.phone
      ? WEB_WIDTH.phone
      : Math.max(WEB_WIDTH.desktop, Math.round(size.width / MOST_SCALE));
    const scale = size.width / width;
    return buildFieldLayout(width, Math.round(size.height / scale), size.phone, scale);
  }, [size]);
  const incident = useMemo(() => {
    const links: number[][] = layout ? layout.nodes.map(() => []) : [];
    layout?.edges.forEach((e, k) => {
      links[e.i].push(k);
      links[e.j].push(k);
    });
    return links;
  }, [layout]);
  // Without an event the engine would send its own small pulses, and this web rests.
  // On a phone the page covers the web, so an event has nowhere to run.
  const engine = activity && !size?.phone ? "live" : "still";
  const graph = useMemo(
    () =>
      layout
        ? JSON.stringify({
            n: layout.nodes.map((n) => [n.x, n.y, n.r]),
            e: layout.edges.filter((e) => e.base).map((e) => [e.i, e.j]),
          })
        : "",
    [layout]
  );
  const svg = useAliveGraph(id, engine, graph, activity);
  const grown = useRef(new Set<number>());
  const walk = useRef({ focus: -1, prev: -1 });
  useEffect(() => {
    grown.current = new Set();
    walk.current = { focus: -1, prev: -1 };
  }, [layout]);

  // In the public site this web takes the place of the points that fly here from the page before,
  // once they have arrived, and gives them back to the page that comes after.
  const field = usePointField();
  const web = useRef<FlowWebDrawing | null>(null);
  const awayLinks = useRef(new Set<number>());
  useLayoutEffect(() => {
    const element = host.current;
    if (!field || !element || !layout) return;
    const drawing = new FlowWebDrawing(
      field,
      element,
      () => ({
        layout,
        hides: (note) => away.current.has(note),
        hidesLink: (link) => awayLinks.current.has(link),
        grown: grown.current,
      }),
      (stands) => element.toggleAttribute("data-arriving", !stands)
    );
    web.current = drawing;
    const remove = field.add(drawing);
    return () => {
      web.current = null;
      remove();
    };
  }, [field, layout]);

  // Notes and links under the page's text go, whole. The text moves and changes with every step.
  const away = useRef(new Set<number>());
  useLayoutEffect(() => {
    const element = svg.current;
    const surface = element?.closest("[data-alive-surface]");
    if (!element || !surface || !layout) return;
    const nodes = [...element.querySelectorAll("[data-node]")];
    const edges = [...element.querySelectorAll("[data-edge]")];
    let frame = 0;
    const clear = () => {
      frame = 0;
      const area = element.getBoundingClientRect();
      const scale = area.width / layout.vw;
      const parts = [...surface.querySelectorAll(OCCUPIED)];
      const room = (part: Element, clear: typeof CLEAR) => {
        const box = part.getBoundingClientRect();
        if (!box.width || !box.height) return [];
        return [
          {
            left: (box.left - area.left - clear.x) / scale,
            right: (box.right - area.left + clear.x) / scale,
            top: (box.top - area.top - clear.y) / scale,
            bottom: (box.bottom - area.top + clear.y) / scale,
          },
        ];
      };
      // In the public site the header stands outside the page.
      const boxes = [
        ...parts.flatMap((part) => room(part, CLEAR)),
        ...[...document.querySelectorAll(HEADER)].flatMap((part) => room(part, HEADER_CLEAR)),
      ];
      const under = (x: number, y: number) =>
        boxes.some((b) => x > b.left && x < b.right && y > b.top && y < b.bottom);
      away.current = new Set(layout.nodes.flatMap((n, i) => (under(n.x, n.y) ? [i] : [])));
      awayLinks.current = new Set();
      const linked = new Set<number>();
      layout.edges.forEach((e, k) => {
        const [a, b] = [layout.nodes[e.i], layout.nodes[e.j]];
        let crossed = away.current.has(e.i) || away.current.has(e.j);
        for (let step = 1; step < 12 && !crossed; step++)
          crossed = under(a.x + ((b.x - a.x) * step) / 12, a.y + ((b.y - a.y) * step) / 12);
        if (crossed) awayLinks.current.add(k);
        else [e.i, e.j].forEach((i) => linked.add(i));
        mark(edges[k], "data-away", crossed ? "" : null);
      });
      // A note that lost every link would stand alone beside the text.
      layout.edges.forEach((e) => [e.i, e.j].forEach((i) => !linked.has(i) && away.current.add(i)));
      nodes.forEach((node, i) => mark(node, "data-away", away.current.has(i) ? "" : null));
      if (web.current && !web.current.pageDraws) field?.relay(web.current);
      // A part that still comes in is measured again where it stops.
      const coming = parts.flatMap((part) =>
        [...part.getAnimations(), ...(part.closest("main")?.getAnimations() ?? [])].filter(
          (animation) => animation.playState !== "finished"
        )
      );
      if (coming.length) void Promise.allSettled(coming.map((each) => each.finished)).then(soon);
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(clear);
    };
    // A new web starts without them; only a change of the text makes them fade.
    mark(element, "data-held", "");
    clear();
    element.getBoundingClientRect();
    mark(element, "data-held", null);
    const changes = new MutationObserver(soon);
    const resizes = new ResizeObserver(soon);
    for (const content of surface.querySelectorAll("[data-field-content]")) {
      changes.observe(content, { childList: true, subtree: true, characterData: true });
      resizes.observe(content);
    }
    void document.fonts.ready.then(soon);
    return () => {
      cancelAnimationFrame(frame);
      changes.disconnect();
      resizes.disconnect();
    };
  }, [field, layout, svg]);

  useEffect(() => {
    const element = svg.current;
    if (!element || !layout) return;
    const place = () => {
      const area = element.getBoundingClientRect();
      const scale = area.width / layout.vw;
      const x = (value: number) => area.left + value * scale;
      const y = (value: number) => area.top + value * scale;
      return { x, y, scale };
    };
    return joinThemeTurn({
      canvas: element,
      visiblePoints: () => {
        if (host.current?.hasAttribute("data-arriving")) return [];
        const { x, y, scale } = place();
        return layout.nodes
          .filter((_, i) => !away.current.has(i))
          .map((n) => [x(n.x), y(n.y), n.r * scale]);
      },
      visibleLines: () => {
        if (host.current?.hasAttribute("data-arriving")) return [];
        const { x, y } = place();
        const edges = element.querySelectorAll("[data-edge]");
        return layout.edges
          .filter((e, k) => (e.base || grown.current.has(k)) && !edges[k].hasAttribute("data-away"))
          .map((e) => [layout.nodes[e.i], layout.nodes[e.j]])
          .map(([a, b]) => [x(a.x), y(a.y), x(b.x), y(b.y)]);
      },
      // The colours follow the theme at once, for the picture that the browser takes now.
      repaint: () => element.setAttribute("data-held", ""),
      hold: () => {},
      release: () => element.removeAttribute("data-held"),
    });
  }, [layout, svg]);

  // Connecting lasts until the last note and link have lit, with or without motion.
  useEffect(() => {
    const element = svg.current;
    if (kind !== "go" || !onLit) return;
    // A field that could not be laid out has nothing to play; it never holds up the page.
    if (!layout || !element) {
      onLit();
      return;
    }
    const style = getComputedStyle(element);
    const hit = seconds(style, "--hit");
    const draw = seconds(style, "--draw");
    const glowIn = seconds(style, "--glow-in");
    const end = Math.max(
      ...layout.nodes.map((n) => n.nd + hit),
      ...layout.edges.map((e, k) => e.dd + (e.base || grown.current.has(k) ? glowIn : draw))
    );
    // The timer alone fires early: the browser starts the animations a frame or more after this
    // effect, so the page also waits for each finite animation to finish.
    let active = true;
    const finite = element
      .getAnimations({ subtree: true })
      .filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
    let timer = 0;
    const floor = new Promise((resolve) => {
      timer = window.setTimeout(resolve, end * 1000);
    });
    void Promise.allSettled([floor, ...finite.map((animation) => animation.finished)]).then(() => {
      if (active) onLit();
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [kind, layout, onLit, svg]);

  // The walking light, and the links the web grows.
  useEffect(() => {
    const element = svg.current;
    if (!element || !layout) return;
    const nodes = [...element.querySelectorAll("[data-node]")];
    const edges = [...element.querySelectorAll("[data-edge]")];
    const state = walk.current;
    const show = (focus: number) => {
      nodes.forEach((node, i) => mark(node, "data-walker", i === focus ? "" : null));
      layout.edges.forEach((e, k) => {
        const lit = focus >= 0 && e.base && (e.i === focus || e.j === focus);
        mark(edges[k], "data-walker", lit ? "" : null);
      });
    };
    if (reduced || kind !== "live" || !LIGHT_WALKS_AT_REST) {
      show(-1);
      return;
    }
    const step = () => {
      if (document.hidden) return;
      if (grown.current.size < GROWN_MAX && Math.random() < 0.45) {
        const pool = layout.edges.flatMap((e, k) => (!e.base && !grown.current.has(k) ? [k] : []));
        if (pool.length) {
          const k = pick(pool);
          grown.current.add(k);
          mark(edges[k], "data-grown", "");
        }
      }
      const seen = (i: number) => !away.current.has(i);
      const next =
        state.focus >= 0
          ? layout.adjBase[state.focus].filter((j) => j !== state.prev && seen(j))
          : [];
      if (!next.length || Math.random() < 0.12) {
        const free = layout.walkable.filter(seen);
        state.prev = -1;
        state.focus = free.length ? pick(free) : -1;
      } else {
        state.prev = state.focus;
        state.focus = pick(next);
      }
      show(state.focus);
    };
    show(state.focus);
    const first = window.setTimeout(step, FIRST_WALK_MS);
    const timer = window.setInterval(step, WALK_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [kind, layout, reduced, svg]);

  // Glow hover (R37 C, shipped on every flow page): nothing moves. The closest note lights,
  // its links warm, the ones nearby wake. A tap lights it for a moment. Holding and stopped
  // pages take no hover, and neither does the field under reduced motion (the board's onMove).
  // The pointer outlives a change of step, so the light stays under a resting pointer.
  const pointer = useRef<{ at: { x: number; y: number } | null; tapAt: number; tapTimer: number }>({
    at: null,
    tapAt: -Infinity,
    tapTimer: 0,
  });
  useEffect(() => () => window.clearTimeout(pointer.current.tapTimer), []);
  useEffect(() => {
    const element = svg.current;
    if (!element || !layout) return;
    if (kind === "hold" || kind === "stop" || reduced) {
      pointer.current.at = null;
      return;
    }
    const surface = element.closest("[data-alive-surface]") ?? element.parentElement;
    if (!surface) return;
    const nodes = [...element.querySelectorAll("[data-node]")];
    const edges = [...element.querySelectorAll("[data-edge]")];
    const centres = layout.nodes.map((n) => [n.x, n.y] as const);
    const state = pointer.current;
    let eased: [number, number] | null = null;
    let lit = -1;
    let shown = new Set<number>();
    let frame = 0;
    const show = (best: number, wake: Set<number>) => {
      if (best !== lit) {
        if (lit >= 0) {
          incident[lit].forEach((k) => mark(edges[k], "data-hover", null));
          mark(nodes[lit], "data-hover", null);
        }
        if (best >= 0) incident[best].forEach((k) => mark(edges[k], "data-hover", ""));
        lit = best;
      }
      for (const i of new Set([...shown, ...wake]))
        mark(nodes[i], "data-hover", wake.has(i) ? "near" : null);
      if (best >= 0) mark(nodes[best], "data-hover", "lit");
      shown = wake;
    };
    const tick = () => {
      frame = 0;
      const matrix = element.getScreenCTM();
      if (!state.at || !matrix) {
        eased = null;
        show(-1, new Set());
        return;
      }
      // The page can scroll under a still pointer, so the pointer is mapped every frame.
      const p = new DOMPoint(state.at.x, state.at.y).matrixTransform(matrix.inverse());
      const [ex, ey] = eased
        ? [eased[0] + (p.x - eased[0]) * 0.25, eased[1] + (p.y - eased[1]) * 0.25]
        : [p.x, p.y];
      eased = [ex, ey];
      let best = -1;
      let bestDistance = LIT_REACH;
      const wake = new Set<number>();
      centres.forEach(([x, y], i) => {
        if (away.current.has(i)) return;
        const distance = Math.hypot(x - ex, y - ey);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = i;
        }
        if (distance < WAKE_REACH) wake.add(i);
      });
      wake.delete(best);
      show(best, wake);
      frame = requestAnimationFrame(tick);
    };
    const follow = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };
    const tapped = () => performance.now() - state.tapAt < TAP_MOUSE_QUIET_MS;
    const move = (event: Event) => {
      const { pointerType, clientX, clientY } = event as PointerEvent;
      if (pointerType !== "mouse" || tapped()) return;
      state.at = { x: clientX, y: clientY };
      follow();
    };
    const leave = () => {
      if (tapped()) return;
      state.at = null;
      follow();
    };
    const tap = (event: Event) => {
      const { pointerType, clientX, clientY } = event as PointerEvent;
      if (pointerType === "mouse") return;
      state.tapAt = performance.now();
      state.at = { x: clientX, y: clientY };
      window.clearTimeout(state.tapTimer);
      state.tapTimer = window.setTimeout(() => {
        state.at = null;
      }, TAP_MS);
      follow();
    };
    surface.addEventListener("pointermove", move, { passive: true });
    surface.addEventListener("pointerleave", leave);
    surface.addEventListener("pointerdown", tap, { passive: true });
    if (state.at) follow();
    return () => {
      surface.removeEventListener("pointermove", move);
      surface.removeEventListener("pointerleave", leave);
      surface.removeEventListener("pointerdown", tap);
      cancelAnimationFrame(frame);
      nodes.forEach((node) => mark(node, "data-hover", null));
      edges.forEach((edge) => mark(edge, "data-hover", null));
    };
  }, [kind, layout, incident, reduced, svg]);

  return (
    <div ref={host} className={`${styles.field} ${phoneStyles.fieldLayout}`} aria-hidden>
      {layout ? (
        <svg
          key={`${layout.vw}x${layout.vh}`}
          ref={svg}
          className={`${styles.canvas} ${styles[kind] ?? ""}`}
          viewBox={`0 0 ${layout.vw} ${layout.vh}`}
          data-alive={engine === "live" ? "loop" : "off"}
          data-graph={graph}
          data-alive-key={id}
          data-entry={`${layout.vw / 2},${Math.round(layout.vh * 0.4)}`}
        >
          {layout.edges.map((e, k) => (
            <g
              key={k}
              data-edge
              className={styles.edge}
              data-new={e.base ? undefined : ""}
              transform={`translate(${e.x} ${e.y}) rotate(${e.a})`}
              style={{ "--dd": `${e.dd}s`, "--w": `${e.w}px` } as CSSProperties}
            >
              <line
                className={styles.link}
                x2={e.w}
                data-exo-t=""
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
          {layout.nodes.map((n, i) => (
            <g key={i}>
              <circle
                data-node
                data-hub={n.hub ? "" : undefined}
                className={styles.node}
                cx={n.x}
                cy={n.y}
                r={n.r}
                style={{ "--nd": `${n.nd}s` } as CSSProperties}
              />
              <circle
                className={styles.halo}
                cx={n.x}
                cy={n.y}
                r={n.r * HALO}
                style={{ "--nd": `${n.nd}s` } as CSSProperties}
              />
            </g>
          ))}
        </svg>
      ) : null}
    </div>
  );
}
