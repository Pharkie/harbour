// The shape the pages draw as decoration: one icon, placed in the arrangements
// `components/site/BrandShape.astro` asks for. This is the plain example that
// ships with Harbour, a circle; an organisation puts its own icon's outline
// here. The outline sits in a 332 x 305 box.

export type Placed = { x: number; y: number; w: number; flip?: boolean };
/** `cross` fills where two copies cross; `cross3`, where all three do. */
export type Arrangement = { width: number; height: number; shapes: Placed[]; fill: string; cross: string; cross3?: string };

export const ARRANGEMENTS = {
  // The welcome band: two teal copies, the larger in front and lower.
  welcome: {
    width: 547,
    height: 514,
    shapes: [
      { x: 0, y: 0, w: 362 },
      { x: 37, y: 40, w: 510 },
    ],
    fill: "var(--teal-600)",
    cross: "var(--teal-700)",
  },
  // The Next event card: three lighter teal copies.
  events: {
    width: 254,
    height: 203,
    shapes: [
      { x: 42, y: 0, w: 130 },
      { x: 0, y: 57, w: 157 },
      { x: 97, y: 54, w: 157 },
    ],
    fill: "var(--teal-400)",
        cross: "var(--teal-500)",
    // The darker centre where all three cross.
    cross3: "var(--teal-800)",
  },
  // The Find a therapist card: two coral copies facing each other, apart.
  therapist: {
    width: 334,
    height: 161,
    shapes: [
      { x: 0, y: 0, w: 167 },
      { x: 190, y: 27, w: 144, flip: true },
    ],
    fill: "var(--coral-500)",
    // Their crossing colour; the two copies do not touch.
    cross: "var(--coral-600)",
  },
  // About's pages: one copy above the heading, .
  about: {
    width: 88,
    height: 81,
    shapes: [{ x: 0, y: 0, w: 88 }],
    fill: "var(--teal-700)",
    cross: "var(--teal-700)",
  },
} satisfies Record<string, Arrangement>;

export const ICON = "M19,152a148,148 0 1,0 296,0a148,148 0 1,0 -296,0Z";
// The drawn outline inside the icon's 332 x 305 viewBox.
export const LEFT = 19;
export const TOP = 4;
export const RIGHT = 315;
export const DRAWN_W = RIGHT - LEFT;
