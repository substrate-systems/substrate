/**
 * The point field: one canvas and one set of points for a whole page. Each drawing says where the
 * points belong while its part of the page is in view; the points travel from one drawing to the
 * next. Nothing here knows which page it serves.
 */

/** One point as it is now. `lit` runs from 0 (ink) to 1 (amber). */
export type FieldPoint = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  alpha: number;
  lit: number;
  /** Fixed per point, 0 to 1: spreads departures and sizes. */
  readonly seed: number;
  /** How hard the point is pulled to its place, so that no two arrive together. */
  readonly pull: number;
  /** The point stays where it is until this time. */
  leavesAt: number;
  /** Light that arrived along a line keeps the point lit until this time. */
  litUntil: number;
};

/** Where a drawing wants one point, relative to the drawing's own box. */
export type Target = {
  x: number;
  y: number;
  radius: number;
  alpha: number;
  lit: number;
};

/** A line between two points and how strong it is. */
export type Link = readonly [a: number, b: number, weight: number];

export type Layout = {
  targets: Target[];
  links: Link[];
  /** Lines fade out between one and two times this length. */
  reach: number;
};

/** Colour channels, ready for `rgb()`: read from the page's tokens. */
export type Channels = readonly [number, number, number];

export type Palette = {
  ink: Channels;
  amber: Channels;
  ground: Channels;
  /** Amber for drawings made of solid points: brighter than `amber` on a light ground. */
  gold: Channels;
  /** The logo's own bright amber, for a faint warm light behind a drawing. */
  phosphor: Channels;
  light: boolean;
};

/** What a drawing gets on every frame. `left` and `top` place its box on the canvas. */
export type Frame = {
  ctx: CanvasRenderingContext2D;
  time: number;
  left: number;
  top: number;
  width: number;
  height: number;
  targets: Target[];
};

export type LabelStyle = {
  size?: number;
  strong?: boolean;
};

/** Where a drawing's card is while a finger moves it, and how visible the card is. */
export type Shift = { x: number; alpha: number };

export interface Drawing {
  /** The part of the page the drawing belongs to; null means the whole window. */
  readonly element: HTMLElement | null;
  /**
   * The tall block that `element` sticks inside, if any. A phone keeps the canvas still while the
   * block fills the screen, and moves it with the page the rest of the time.
   */
  readonly sticksIn?: HTMLElement;
  /** The drawing has no room at this window size, so its part of the page goes without. */
  readonly away?: boolean;
  /** The drawing takes the points once more than this of its height shows, in px. */
  readonly enough?: number;
  /** Solid drawings are made of the points themselves: flat, golden, and warm on a light ground. */
  readonly solid?: boolean;
  /** The pointer's light walks over the points. */
  readonly pointerLights?: boolean;
  /** The points make a little room for the pointer. */
  readonly pointerPushes?: boolean;
  /**
   * The page itself shows what the points have become, in their place: the canvas stays empty and
   * at rest until `giveBack`, when it shows the points again to fly on from there.
   */
  readonly pageDraws?: boolean;
  giveBack?(): void;
  /** Overrides each point's own pull: used by a drawing whose targets move all the time. */
  readonly spring?: { pull: number; damping: number };
  /** Paint the last points first, so that the first ones stay on top. */
  readonly firstOnTop?: boolean;

  lay(width: number, height: number): Layout;
  /** Moves the targets. Returns true while the drawing itself keeps moving. */
  live?(frame: Frame): boolean;
  /** Painted under the lines and points. */
  under?(frame: Frame): void;
  /** Painted over them. Returns true while something here still settles. */
  over?(frame: Frame): boolean;
  /** How strong a lit line stays, 0 to 1: a drawing can let one light stand back for another. */
  lineLight?(a: number, b: number): number;
  /** How long a point waits before it leaves for this drawing, in ms. */
  hold?(index: number): number;
  /** Runs each time the drawing takes over the points. */
  enter?(): void;
  /** Painted while another drawing has the points; returns true while something still fades. */
  leave?(frame: Omit<Frame, "targets">): boolean;
  /** Where the drawing's card is while it is swiped. */
  shift?(): Shift;
}

/** A line of light that runs from the first point to the second. */
export type Pulse = { gap?: number; duration?: number; stay?: number };
