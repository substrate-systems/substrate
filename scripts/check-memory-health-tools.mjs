// Keeps contracts/memory-health-tools-v1.json in step with the Exomem repo's list of tools.
//
//   node scripts/check-memory-health-tools.mjs <path-to-mcp_tool_schemas.json>
//     Exits 1 when Exomem no longer offers a tool, field or action that the memory health check
//     uses, or requires other fields of those tools. The weekly drift workflow runs this against
//     Exomem main.
//
// The copy holds only what the check sends. Exomem's list changes with every new field and every
// reworded description, and none of those can break the check, so they do not fail this run.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const COPY = "contracts/memory-health-tools-v1.json";

function differences(copy, live) {
  const found = [];
  for (const [tool, { required, properties }] of Object.entries(copy)) {
    const schema = live[tool]?.inputSchema;
    if (!schema) {
      found.push(`${tool}: no such tool`);
      continue;
    }
    for (const [field, { enum: actions = [] }] of Object.entries(properties)) {
      const offered = schema.properties?.[field];
      if (!offered) {
        found.push(`${tool}.${field}: no such field`);
        continue;
      }
      for (const action of actions) {
        if (!offered.enum?.includes(action)) found.push(`${tool}.${field}: no "${action}"`);
      }
    }
    const now = [...(schema.required ?? [])].sort().join(", ");
    if (now !== [...required].sort().join(", "))
      found.push(`${tool}: now requires ${now || "none"}`);
  }
  return found;
}

try {
  const [listFile] = process.argv.slice(2);
  if (!listFile)
    throw new Error("usage: check-memory-health-tools.mjs <path-to-mcp_tool_schemas.json>");
  const copyFile = fileURLToPath(new URL(`../${COPY}`, import.meta.url));
  const found = differences(
    JSON.parse(readFileSync(copyFile, "utf8")),
    JSON.parse(readFileSync(listFile, "utf8"))
  );
  if (found.length > 0) {
    throw new Error(
      `the memory health check no longer fits Exomem's tools:\n  ${found.join("\n  ")}\n` +
        `  change ${COPY} and src/exomem-gateway/memory-health.ts, then release the gateway.`
    );
  }
  console.log(`the memory health check fits ${listFile}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
