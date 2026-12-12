import { z } from "zod";

export const HOME_PASTE_MAX_BYTES = 16 * 1024;

export function homePasteHasWebScheme(text: string): boolean {
  // These are the two HTTP URI scheme tokens. Browsers ignore the ASCII separators in a URL.
  return /https?:/i.test(text.replace(/[\t\n\r]/g, ""));
}

// Quotes and list items nest by their line prefixes, and the Markdown parser's time grows with that
// depth: 16 KiB of nested list markers takes seconds and then overflows the stack. Real text nests
// a few levels, so refuse deeper text before any parse runs.
const MAX_CONTAINER_DEPTH = 16;
// CommonMark's container markers: `>`, or a bullet or ordered-list marker followed by a space or tab.
const CONTAINER_MARKER = /[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))/y;

function containerDepth(line: string): number {
  let markers = 0;
  CONTAINER_MARKER.lastIndex = 0;
  while (markers <= MAX_CONTAINER_DEPTH && CONTAINER_MARKER.exec(line)) markers++;
  if (markers === 0) return 0;
  // A list item nests under the one above it by indentation, at two or more columns a level.
  const indent = /^[ \t]*/.exec(line)![0].replace(/\t/g, "    ").length;
  return markers + Math.floor(indent / 2);
}

// A lone UTF-16 surrogate cannot be encoded as UTF-8. String.prototype.isWellFormed and regex
// lookbehind are both missing before Safari 16.4, so remove the valid pairs and look for what is left.
function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDFFF]/.test(text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""));
}

export function homePasteInputIssue(
  text: string
): "empty" | "too_large" | "markup" | "invalid" | "nested" | null {
  if (!text.trim()) return "empty";
  if (
    text.length > HOME_PASTE_MAX_BYTES ||
    new TextEncoder().encode(text).byteLength > HOME_PASTE_MAX_BYTES
  ) {
    return "too_large";
  }
  // The writer accepts UTF-8 text. Only tab and line separators are useful control characters here.
  if (hasLoneSurrogate(text) || /\p{Cc}/u.test(text.replace(/[\t\n\r]/g, ""))) return "invalid";
  if (homePasteHasWebScheme(text)) return "markup";
  if (text.split(/\r\n?|\n/).some((line) => containerDepth(line) > MAX_CONTAINER_DEPTH)) return "nested";
  return null;
}

// The writer projects up to eight warnings of 300 Unicode characters each.
export const HomePasteWarnings = z.array(z.string().max(600)).max(8);
const WarningSummary = {
  warnings: HomePasteWarnings,
  warningCount: z.number().int().nonnegative(),
};

export const HomePasteOutcome = z.discriminatedUnion("state", [
  z.object({ state: z.literal("saved"), ...WarningSummary }),
  z.object({ state: z.literal("already_saved"), ...WarningSummary }),
  z.object({ state: z.literal("unavailable") }),
  z.object({ state: z.literal("unknown") }),
]);
export type HomePasteOutcome = z.infer<typeof HomePasteOutcome>;
