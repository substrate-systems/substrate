import { z } from "zod";
import type { InvolvementLevelKey } from "@/components/exomem/involvement-levels";
import data from "./assistant-instructions.json";
import { INSTRUCTION_BLOCKS, INSTRUCTIONS } from "./instruction-blocks.generated";

// The file is copied from the Evermatter repository (docs/assistant-instructions.json)
// by scripts/sync-exomem-instruction-blocks.mjs. Parsing it here makes a changed shape
// fail the build instead of showing a person a wrong place to paste.
const Part = z.enum(["skills", "learning"]);
const Assistant = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    context: z.enum(["conversation", "coding"]),
    where: z.array(z.string().min(1)).min(1).optional(),
    file: z.string().min(1).optional(),
    field_limit: z.number().int().positive().optional(),
  })
  .refine((assistant) => assistant.where || assistant.file, "an assistant needs a place");
const Data = z.object({
  before_level: z.object({
    off: z.array(Part),
    light: z.array(Part),
    balanced: z.array(Part),
    maximal: z.array(Part),
  }),
  assistants: z.array(Assistant).min(1),
});

const parsed = Data.parse(data);

/**
 * ChatGPT has one field, “ChatGPT instructions”, which holds 1,500 characters on Free and Go and
 * 5,000 on Plus or higher. Its phone apps have another way to it. All of this is from OpenAI's help
 * article 8096356, read on 31 December 2026. The copied file still names the field that ChatGPT had
 * before. Remove `where` here when it has the new name.
 */
export const CHATGPT = {
  where: ["Settings", "Personalization", "Custom instructions", "ChatGPT", "ChatGPT instructions"],
  confirm: "Save",
  onPhone: ["Settings", "Customize ChatGPT", "Enable customization", "Custom Instructions"],
  shorterField: { plans: "Free and Go" },
  longerField: { plans: "Plus or higher", limit: 5000 },
};

export type Assistant = z.infer<typeof Assistant> & Partial<Omit<typeof CHATGPT, "where">>;
export const ASSISTANTS: readonly Assistant[] = parsed.assistants.map((assistant) =>
  assistant.id === "chatgpt" ? { ...assistant, ...CHATGPT } : assistant
);

/** What each part before the level block is about, for a person whose field has no room for it. */
const ABOUT: Record<z.infer<typeof Part>, readonly string[]> = {
  skills: ["your skills"],
  learning: ["facts from your work", "files that you give it"],
};

/** The texts a person pastes at a level, in the order the Evermatter guide gives. */
export function pasteParts(level: InvolvementLevelKey): string[] {
  return [
    ...parsed.before_level[level].map((part) => INSTRUCTIONS[part]),
    INSTRUCTION_BLOCKS[level],
  ];
}

/**
 * The one text to paste into an assistant. Where its field cannot hold every part, the text is the
 * level block alone. The block has the level's own rules for recall and for saving, but not those of
 * the parts before it: to follow the person's skills and, at the two higher levels, to recall before
 * a task, to save each reusable fact and to keep each file handed over. `more` is then those parts,
 * for the plans with a longer field, and `leftOut` is what they are about.
 */
export function pasteFor(
  assistant: Assistant,
  level: InvolvementLevelKey
): { text: string; more: string | null; leftOut: readonly string[] } {
  const parts = pasteParts(level);
  const all = parts.join("\n\n");
  if (all.length <= (assistant.field_limit ?? Infinity))
    return { text: all, more: null, leftOut: [] };
  return {
    text: INSTRUCTION_BLOCKS[level],
    more: parts.slice(0, -1).join("\n\n"),
    leftOut: parsed.before_level[level].flatMap((part) => ABOUT[part]),
  };
}
