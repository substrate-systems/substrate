/**
 * Whether an element stays on the screen while the block around it scrolls past. The style sheet
 * decides it: where a window is too small for that, the same content stands in the page instead.
 */
export const sticks = (element: HTMLElement) => getComputedStyle(element).position === "sticky";
