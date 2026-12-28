import type { FieldLayout } from "../../flow-field-layout";
import type { PointField } from "../engine";
import type { Drawing, Frame, Layout, Target } from "../types";

/** A note and a link at rest, as FlowField.module.css has them (`--note` and `--line`). */
const NOTE = { dark: 0.26, light: 0.3 };
const LINK = { dark: 0.1, light: 0.13 };
/** A line is as strong as its weaker point times this (engine.ts, `strength()`). */
const LINE_OF_POINT = 1.6;
/** A point this close to its note is there: in pixels, and in how strongly it shows. */
const THERE = { away: 0.5, fainter: 0.012 };

/** What FlowField shows now. */
export type FlowWeb = {
  layout: FieldLayout;
  /** The notes and links that would touch the page's text, by index. */
  hides(note: number): boolean;
  hidesLink(link: number): boolean;
  /** The links that the web has grown. */
  grown: ReadonlySet<number>;
};

/**
 * The web of a flow page, for the way into it and out of it. The points fly to its notes, and then
 * the page's own web stands in their place (`stand`), which has the light and the pointer; the
 * canvas rests. On the way out the points go on from there.
 */
export class FlowWebDrawing implements Drawing {
  pageDraws: boolean;
  private leaving = false;

  constructor(
    private readonly field: PointField,
    readonly element: HTMLElement,
    private readonly web: () => FlowWeb,
    /** Shows the page's own web, or takes it away. */
    private readonly stand: (stands: boolean) => void
  ) {
    // With nothing on the canvas there is nothing to come from: a first page, or the next step.
    this.pageDraws = !field.paints;
    stand(this.pageDraws);
  }

  lay(width: number): Layout {
    const { layout, hides, hidesLink, grown } = this.web();
    const { nodes, edges } = layout;
    const theme = this.field.palette.light ? "light" : "dark";
    const scale = width / layout.vw;
    const targets = this.field.points.map((_, i): Target => {
      const note = nodes[i % nodes.length];
      const shows = i < nodes.length && !hides(i);
      return {
        x: note.x * scale,
        y: note.y * scale,
        radius: note.r * scale,
        alpha: shows ? NOTE[theme] : 0,
        lit: 0,
      };
    });
    const weight = LINK[theme] / (NOTE[theme] * LINE_OF_POINT);
    const links = edges.flatMap((edge, k) =>
      (edge.base || grown.has(k)) && !hidesLink(k) ? [[edge.i, edge.j, weight] as const] : []
    );
    return { targets, links, reach: Infinity };
  }

  live({ time, left, top, targets }: Frame) {
    if (this.pageDraws || this.leaving) return false;
    const all = this.field.points.every((point, i) => {
      const { x, y, alpha } = targets[i];
      if (point.leavesAt > time || Math.abs(point.alpha - alpha) > THERE.fainter) return false;
      return !alpha || Math.hypot(left + x - point.x, top + y - point.y) < THERE.away;
    });
    if (all) {
      this.pageDraws = true;
      this.stand(true);
    }
    return !all;
  }

  giveBack() {
    this.leaving = true;
    this.pageDraws = false;
    this.stand(false);
  }
}
