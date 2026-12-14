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
    setup: z.string().min(1).optional(),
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

export type Assistant = z.infer<typeof Assistant>;
export const ASSISTANTS: readonly Assistant[] = parsed.assistants;

/** The texts a person pastes at a level, in the order the Evermatter guide gives. */
export function pasteParts(level: InvolvementLevelKey): string[] {
  return [
    ...parsed.before_level[level].map((part) => INSTRUCTIONS[part]),
    INSTRUCTION_BLOCKS[level],
  ];
}

/**
 * The text for each field the assistant has, in order. Parts stay whole: where a
 * field has a limit, consecutive parts share a field only while they fit, so an
 * assistant with a 1,500-character field gets one paste per field.
 */
export function fieldsFor(assistant: Assistant, level: InvolvementLevelKey): string[] {
  const parts = pasteParts(level);
  const limit = assistant.field_limit;
  if (!limit) return [parts.join("\n\n")];
  const fields: string[] = [];
  for (const part of parts) {
    const last = fields.at(-1);
    if (last !== undefined && last.length + 2 + part.length <= limit) {
      fields[fields.length - 1] = `${last}\n\n${part}`;
    } else {
      fields.push(part);
    }
  }
  return fields;
}
