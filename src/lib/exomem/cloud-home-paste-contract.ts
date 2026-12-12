import { z } from "zod";

export const HOME_PASTE_MAX_BYTES = 16 * 1024;

export function homePasteHasWebScheme(text: string): boolean {
  // These are the two HTTP URI scheme tokens. Browsers ignore the ASCII separators in a URL.
  return /https?:/i.test(text.replace(/[\t\n\r]/g, ""));
}

// A lone UTF-16 surrogate cannot be encoded as UTF-8. String.prototype.isWellFormed and regex
// lookbehind are both missing before Safari 16.4, so remove the valid pairs and look for what is left.
function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDFFF]/.test(text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""));
}

export function homePasteInputIssue(
  text: string
): "empty" | "too_large" | "markup" | "invalid" | null {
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
