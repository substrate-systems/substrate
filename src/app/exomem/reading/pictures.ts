import type { Shape } from "@/components/exomem/point-field/drawings/shape";

/** What the points can draw at the top of a page for reading. */
export const PICTURES = {
  plug: { path: "M8.7 2.8v5M15.3 2.8v5M5.5 7.8h13v4.2a6.5 6.5 0 0 1-13 0zM12 18.5v3.3" },
  house: { path: "M3 11.5L12 3.5l9 8M5.5 9.5V20h13V9.5M9.8 20v-6h4.4v6" },
  calendar: {
    path: "M4.7 5.3h14.6A1.7 1.7 0 0 1 21 7v12a1.7 1.7 0 0 1-1.7 1.7H4.7A1.7 1.7 0 0 1 3 19V7a1.7 1.7 0 0 1 1.7-1.7zM3 10h18M8 2.8v4.7M16 2.8v4.7M7.5 14.5h3.5",
  },
  envelope: {
    path: "M4.5 5.5h15A1.5 1.5 0 0 1 21 7v10.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5V7a1.5 1.5 0 0 1 1.5-1.5zM3.5 7l8.5 6.8L20.5 7",
  },
  closedEye: {
    path: "M2.5 12c2.5-4.3 5.7-6.5 9.5-6.5s7 2.2 9.5 6.5c-2.5 4.3-5.7 6.5-9.5 6.5S5 16.3 2.5 12zM12 9.2a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6zM4.5 20.5L19.5 3.5",
  },
  shield: { path: "M12 2.8l8 2.9v5.8c0 4.7-3 7.9-8 9.7-5-1.8-8-5-8-9.7V5.7zM12 8v4.8M12 15.9v.3" },
  lock: {
    path: "M6 10.5h12a1.5 1.5 0 0 1 1.5 1.5v7.5A1.5 1.5 0 0 1 18 21H6a1.5 1.5 0 0 1-1.5-1.5V12A1.5 1.5 0 0 1 6 10.5zM7.8 10.5V7.2a4.2 4.2 0 0 1 8.4 0v3.3M12 14.3v3",
  },
  cap: {
    path: "M12 4.5L22 9.3 12 14 2 9.3zM6.3 11.8v4.7c2.7 2.4 8.7 2.4 11.4 0v-4.7M3.5 21.5L20.5 2.5",
  },
  out: {
    path: "M12 15V3.3M7.3 8L12 3.3 16.7 8M4 13.5V19a1.7 1.7 0 0 0 1.7 1.7h12.6A1.7 1.7 0 0 0 20 19v-5.5",
  },
  glass: {
    path: "M5.5 3h13M5.5 21h13M7.3 3c0 5.2 9.4 5.3 9.4 9s-9.4 3.8-9.4 9M16.7 3c0 5.2-9.4 5.3-9.4 9s9.4 3.8 9.4 9",
  },
  key: {
    path: "M12.5 8a4.8 4.8 0 1 1-9.6 0 4.8 4.8 0 0 1 9.6 0zM11.2 11.3L20.8 21M17.3 17.5l2.7-2.7M14.3 14.5l2.2-2.2",
  },
  adult: { text: "18+" },
  flag: { path: "M5.5 21.5V3M5.5 4.2c4.5-2.5 7.5 2.3 13.5 0v9.6c-6 2.3-9-2.5-13.5 0" },
} satisfies Record<string, Shape>;

export type PictureName = keyof typeof PICTURES;
