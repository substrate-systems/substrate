import { z } from "zod";

export const HOME_PASTE_MAX_BYTES = 16 * 1024;

export function homePasteInputIssue(text: string): "empty" | "too_large" | "link" | null {
  if (!text.trim()) return "empty";
  if (
    text.length > HOME_PASTE_MAX_BYTES ||
    new TextEncoder().encode(text).byteLength > HOME_PASTE_MAX_BYTES
  ) {
    return "too_large";
  }
  // Reserve the two web schemes, including inside prose. The writer checks
  // decoded URL credentials only on egress. Browsers ignore these ASCII separators in a URL.
  if (/https?:/i.test(text.replace(/[\t\n\r]/g, ""))) return "link";
  return null;
}

export const HomePasteOutcome = z.discriminatedUnion("state", [
  z.object({ state: z.literal("saved"), warnings: z.boolean() }),
  z.object({ state: z.literal("already_saved"), warnings: z.boolean() }),
  z.object({ state: z.literal("unavailable") }),
  z.object({ state: z.literal("unknown") }),
]);
export type HomePasteOutcome = z.infer<typeof HomePasteOutcome>;
