// Keeps two generated files and one copied file in step with the Exomem repo.
//
//   npm run sync:instruction-blocks -- <path-to-exomem-repo>
//     Copies the assistant instruction blocks from docs/prominence.md into
//     src/app/exomem/home/instruction-blocks.generated.ts, and the Cloud
//     transfer tools' names, actions, input properties, required lists and defaults
//     from tests/fixtures/mcp_cloud_only_tool_schemas.json
//     into src/exomem-gateway/cloud-transfer-tools.generated.ts. Both record
//     the Exomem commit they came from. It also copies docs/assistant-instructions.json
//     to src/app/exomem/home/assistant-instructions.json unchanged.
//
//   npm run sync:instruction-blocks -- --check <path-to-prominence.md> [<path-to-mcp_cloud_only_tool_schemas.json>]
//     Compares each committed generated file with its source and exits 1 when
//     any block, tool, action, input property, required list or default differs. The weekly drift workflow runs this
//     against Exomem main.
//
// The skills and learning instructions are synced too: Home hands them out ahead of
// the level block, and an unmapped fenced block in the doc fails both modes.
//
// Home hands these blocks to a Cloud user to paste into an assistant that has no
// Exomem plugin. The doc warns that a shortened capture list silently drops
// whole classes of capture, so the blocks are copied byte for byte, never
// retyped. Sync reads the doc from the repo's HEAD commit, not its working tree,
// so the commit written to the generated file is exactly the text it holds.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";
import remarkParse from "remark-parse";
import { unified } from "unified";

const DOC_PATH = "docs/prominence.md";
const OUTPUT_PATH = fileURLToPath(
  new URL("../src/app/exomem/home/instruction-blocks.generated.ts", import.meta.url)
);
const TOOLS_FIXTURE_PATH = "tests/fixtures/mcp_cloud_only_tool_schemas.json";
// Where each assistant keeps the instructions, and what goes before the level block.
// Copied byte for byte; Home parses it, and the drift workflow diffs the copy.
const ASSISTANTS_PATH = "docs/assistant-instructions.json";
const ASSISTANTS_OUTPUT_PATH = fileURLToPath(
  new URL("../src/app/exomem/home/assistant-instructions.json", import.meta.url)
);
const TOOLS_OUTPUT_PATH = fileURLToPath(
  new URL("../src/exomem-gateway/cloud-transfer-tools.generated.ts", import.meta.url)
);

// The four levels are a closed set that the doc's own level table fixes, so the
// level word that starts each heading is a sound key. It is not free text.
const LEVELS = ["off", "light", "balanced", "maximal"];

// The instructions a person pastes ahead of the level block. The doc names each by
// a fixed heading, the same names Evermatter's code gives them (SKILLS_INSTRUCTION,
// LEARNING_INSTRUCTION), so the heading's opening words are a closed key, not prose.
const INSTRUCTIONS = { skills: "The skills instruction", learning: "The learning instruction" };

// Every fenced block in this section is text Home hands out. One this script does not
// map is an error, never a skip: a skipped block is a text Home silently goes without.
const SECTION = "Copy-paste blocks";

// The Cloud gateway serves exactly these two Exomem commands from the control plane (the
// registry's executor "control_plane"). The names select their fixture entries; the
// rest of the contract comes from the fixture, so a change in Exomem is a diff here, not a hand edit.
const TRANSFER_TOOLS = ["observe_transfer", "transfer_memory"];

function git(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

function textOf(node) {
  if (typeof node.value === "string") return node.value;
  return (node.children ?? []).map(textOf).join("");
}

function keyOf(heading) {
  const level = heading.split(/\s+/)[0].toLowerCase();
  if (LEVELS.includes(level)) return level;
  return Object.keys(INSTRUCTIONS).find((key) => heading.startsWith(INSTRUCTIONS[key])) ?? null;
}

// Returns the four level blocks and the instructions, each keyed as Home reads them.
export function extractBlocks(markdown) {
  const { children } = unified().use(remarkParse).parse(markdown);
  const start = children.findIndex(
    (node) => node.type === "heading" && node.depth === 2 && textOf(node).trim() === SECTION
  );
  if (start < 0) throw new Error(`${DOC_PATH} has no "${SECTION}" section`);
  const end = children.findIndex(
    (node, index) => index > start && node.type === "heading" && node.depth <= 2
  );
  const section = children.slice(start + 1, end < 0 ? undefined : end);

  // Every fence in the section must sit under a mapped ### heading, one per heading: a fence
  // anywhere else is a block Home would never show, so it fails instead of being skipped.
  const blocks = {};
  const headings = [];
  let heading = null;
  for (const node of section) {
    if (node.type === "heading") {
      heading = { text: textOf(node).trim(), depth: node.depth };
      if (node.depth === 3) headings.push(heading.text);
      continue;
    }
    if (node.type !== "code") continue;
    const key = heading?.depth === 3 ? keyOf(heading.text) : null;
    const where = heading ? `"${heading.text}"` : `"${SECTION}", before its first heading,`;
    if (!key)
      throw new Error(`${DOC_PATH}: ${where} holds a fenced block this script does not sync`);
    if (key in blocks) {
      throw new Error(`${DOC_PATH}: "${key}" has more than one fenced block`);
    }
    blocks[key] = node.value;
  }
  const seen = new Set();
  for (const text of headings) {
    const key = keyOf(text);
    if (!key) continue;
    if (seen.has(key)) throw new Error(`${DOC_PATH} has two "${key}" headings`);
    seen.add(key);
    if (!(key in blocks)) {
      throw new Error(`${DOC_PATH}: the "${text}" heading is not followed by a fenced block`);
    }
  }

  const missing = [...LEVELS, ...Object.keys(INSTRUCTIONS)].filter((key) => !blocks[key]);
  if (missing.length > 0) {
    throw new Error(`${DOC_PATH} has no block for: ${missing.join(", ")}`);
  }
  return blocks;
}

// What the gateway needs from each tool's inputSchema: the action union, every property name,
// the required list and the declared defaults. Types and descriptions stay in Exomem.
function extractTransferTools(fixtureText) {
  const fixture = JSON.parse(fixtureText);
  const tools = {};
  for (const name of TRANSFER_TOOLS) {
    const schema = fixture[name]?.inputSchema;
    const properties = schema?.properties;
    const actions = properties?.action?.enum;
    if (
      !Array.isArray(actions) ||
      actions.length === 0 ||
      actions.some((a) => typeof a !== "string")
    ) {
      throw new Error(`${TOOLS_FIXTURE_PATH} has no action list for ${name}`);
    }
    // The gateway validates with a strict object, so only a closed schema is one it implements.
    if (schema.additionalProperties !== false) {
      throw new Error(`${TOOLS_FIXTURE_PATH}: ${name} no longer sets additionalProperties false`);
    }
    const required = schema.required ?? [];
    if (!Array.isArray(required) || required.some((key) => !Object.hasOwn(properties, key))) {
      throw new Error(`${TOOLS_FIXTURE_PATH}: ${name} requires a property it does not declare`);
    }
    const defaults = {};
    for (const [key, property] of Object.entries(properties)) {
      if (Object.hasOwn(property, "default")) defaults[key] = property.default;
    }
    // Property and required order carry no meaning in a JSON Schema, so sort them: a reorder is no drift.
    tools[name] = {
      actions,
      properties: Object.keys(properties).sort(),
      required: [...required].sort(),
      defaults,
    };
  }
  return tools;
}

function renderTransferTools(tools, commit) {
  const entries = TRANSFER_TOOLS.map((name) => `  ${name}: ${JSON.stringify(tools[name])},`);
  return [
    "// Generated by scripts/sync-exomem-instruction-blocks.mjs. Do not edit by hand.",
    "// Regenerate: npm run sync:instruction-blocks -- <path-to-exomem-repo>",
    "",
    "export const CLOUD_TRANSFER_TOOLS_SOURCE = {",
    '  repo: "exomem",',
    `  path: ${JSON.stringify(TOOLS_FIXTURE_PATH)},`,
    `  commit: ${JSON.stringify(commit)},`,
    "} as const;",
    "",
    "export const CLOUD_TRANSFER_TOOLS = {",
    ...entries,
    "} as const;",
    "",
  ].join("\n");
}

function render(blocks, commit) {
  const entries = LEVELS.map((level) => `  ${level}: ${JSON.stringify(blocks[level])},`);
  const instructions = Object.keys(INSTRUCTIONS).map(
    (key) => `  ${key}: ${JSON.stringify(blocks[key])},`
  );
  return [
    "// Generated by scripts/sync-exomem-instruction-blocks.mjs. Do not edit by hand.",
    "// Regenerate: npm run sync:instruction-blocks -- <path-to-exomem-repo>",
    "",
    "export const INSTRUCTION_BLOCKS_SOURCE = {",
    '  repo: "exomem",',
    `  path: ${JSON.stringify(DOC_PATH)},`,
    `  commit: ${JSON.stringify(commit)},`,
    "} as const;",
    "",
    "export const INSTRUCTION_BLOCKS = {",
    ...entries,
    "} as const;",
    "",
    "export const INSTRUCTIONS = {",
    ...instructions,
    "} as const;",
    "",
  ].join("\n");
}

async function sync(repo) {
  const commit = git(repo, "rev-parse", "HEAD").trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`unexpected commit from git: ${commit}`);
  // Refuse a feature branch: the recorded commit must be one that Exomem shipped.
  try {
    git(repo, "merge-base", "--is-ancestor", "HEAD", "origin/main");
  } catch {
    throw new Error(
      `exomem HEAD ${commit} is not an ancestor of origin/main; check out main and run git fetch first`
    );
  }
  const blocks = extractBlocks(git(repo, "show", `HEAD:${DOC_PATH}`));
  const tools = extractTransferTools(git(repo, "show", `HEAD:${TOOLS_FIXTURE_PATH}`));
  writeFileSync(ASSISTANTS_OUTPUT_PATH, git(repo, "show", `HEAD:${ASSISTANTS_PATH}`));
  // Format with the repo's Prettier so `npm run format:check` accepts the files.
  for (const [path, text] of [
    [OUTPUT_PATH, render(blocks, commit)],
    [TOOLS_OUTPUT_PATH, renderTransferTools(tools, commit)],
  ]) {
    const options = await resolveConfig(path);
    writeFileSync(path, await format(text, { ...options, filepath: path }));
  }
  const lengths = Object.keys(blocks)
    .map((key) => `${key}=${blocks[key].length}`)
    .join(" ");
  const actions = TRANSFER_TOOLS.map(
    (name) => `${name}=${tools[name].actions.join("|")} (${tools[name].properties.join(",")})`
  ).join(" ");
  console.log(
    `wrote ${OUTPUT_PATH}\n  wrote ${TOOLS_OUTPUT_PATH}\n  wrote ${ASSISTANTS_OUTPUT_PATH}\n  exomem ${commit}\n` +
      `  block lengths: ${lengths}\n  transfer tools: ${actions}`
  );
}

async function checkTransferTools(fixtureFile) {
  const expected = extractTransferTools(readFileSync(fixtureFile, "utf8"));
  const { CLOUD_TRANSFER_TOOLS, CLOUD_TRANSFER_TOOLS_SOURCE } = await import(
    pathToFileURL(TOOLS_OUTPUT_PATH).href
  );
  // Name each part that drifted: an action, a property, the required list or a default.
  const stale = TRANSFER_TOOLS.flatMap((name) =>
    Object.keys(expected[name])
      .filter(
        (part) =>
          JSON.stringify(CLOUD_TRANSFER_TOOLS[name]?.[part]) !==
          JSON.stringify(expected[name][part])
      )
      .map((part) => `${name}.${part}`)
  );
  if (stale.length > 0) {
    throw new Error(
      `transfer tool contract differs from ${fixtureFile} for: ${stale.join(", ")}\n` +
        `  committed copy is from exomem ${CLOUD_TRANSFER_TOOLS_SOURCE.commit}\n` +
        "  run: npm run sync:instruction-blocks -- <path-to-exomem-repo>"
    );
  }
  console.log(
    `transfer tools match ${fixtureFile} (copied from exomem ${CLOUD_TRANSFER_TOOLS_SOURCE.commit})`
  );
}

async function checkBlocks(docFile) {
  const expected = extractBlocks(readFileSync(docFile, "utf8"));
  // Node 24 loads the .ts file by stripping its types, so no build step is needed.
  const {
    INSTRUCTION_BLOCKS,
    INSTRUCTIONS: COMMITTED,
    INSTRUCTION_BLOCKS_SOURCE,
  } = await import(pathToFileURL(OUTPUT_PATH).href);
  const committed = { ...INSTRUCTION_BLOCKS, ...COMMITTED };
  const stale = Object.keys(expected).filter((key) => committed[key] !== expected[key]);
  if (stale.length > 0) {
    throw new Error(
      `instruction blocks differ from ${docFile} for: ${stale.join(", ")}\n` +
        `  committed copy is from exomem ${INSTRUCTION_BLOCKS_SOURCE.commit}\n` +
        "  run: npm run sync:instruction-blocks -- <path-to-exomem-repo>"
    );
  }
  console.log(
    `instruction blocks match ${docFile} (copied from exomem ${INSTRUCTION_BLOCKS_SOURCE.commit})`
  );
}

// Each source is checked on its own, so one run reports every drifted file.
async function check(docFile, fixtureFile) {
  const checks = [checkBlocks(docFile), ...(fixtureFile ? [checkTransferTools(fixtureFile)] : [])];
  const failed = (await Promise.allSettled(checks)).filter(
    (result) => result.status === "rejected"
  );
  if (failed.length > 0) {
    throw new Error(failed.map((result) => result.reason?.message ?? result.reason).join("\n"));
  }
}

async function main([first, second, third]) {
  if (first === "--check" && second) return check(second, third);
  if (first && !first.startsWith("--")) return sync(first);
  throw new Error(
    "usage: sync-exomem-instruction-blocks.mjs <path-to-exomem-repo>\n" +
      "       sync-exomem-instruction-blocks.mjs --check <path-to-prominence.md> [<path-to-mcp_cloud_only_tool_schemas.json>]"
  );
}

// Run only as a script, so a test can import extractBlocks.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
