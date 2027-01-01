import { z } from "zod";
import { homePasteHasWebAddress } from "./cloud-home-paste-web-address";

export const HOME_PASTE_MAX_BYTES = 16 * 1024;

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
  // The writer accepts UTF-8 text. Only tab, line and page separators are useful control characters
  // here: slides paste line breaks as vertical tabs, and PDFs paste page breaks as form feeds.
  if (hasLoneSurrogate(text) || /\p{Cc}/u.test(text.replace(/[\t\n\r\v\f]/g, ""))) return "invalid";
  if (homePasteHasWebAddress(text)) return "markup";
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
