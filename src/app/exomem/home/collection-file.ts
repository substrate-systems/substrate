import type { Field, Row } from "./collection-view";

/** Home builds the file in the browser, so it has an end; an assistant can export more. */
export const MOST_ROWS = 10_000;

/** A spreadsheet runs a cell that begins like this, so it is written as text. */
const RUNS = /^[=+\-@\t\r]/;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const text =
    typeof value === "string"
      ? value
      : Array.isArray(value) && value.every((part) => typeof part !== "object")
        ? value.join("; ")
        : JSON.stringify(value);
  const safe = RUNS.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** With a mark at the start, so that a spreadsheet reads letters such as "õ" rightly. */
export function csvOf(fields: readonly Field[], rows: readonly Row[]): string {
  const lines = [
    fields.map(({ name }) => csvCell(name)),
    ...rows.map(({ values }) => fields.map(({ name }) => csvCell(values[name]))),
  ];
  return `\uFEFF${lines.map((line) => line.join(",")).join("\r\n")}\r\n`;
}

export const jsonOf = (fields: readonly Field[], rows: readonly Row[]): string =>
  `${JSON.stringify(
    rows.map(({ values }) =>
      Object.fromEntries(
        fields.flatMap(({ name }) => (name in values ? [[name, values[name]]] : []))
      )
    ),
    null,
    2
  )}\n`;

/** The collection's own name, without what a file's name cannot hold. */
export function fileName(title: string, kind: "csv" | "json"): string {
  const name = title
    .replace(/[\p{Cc}\\/:*?"<>|]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${name || "Collection"}.${kind}`;
}

export function saveFile(name: string, kind: "csv" | "json", text: string) {
  const type = kind === "csv" ? "text/csv;charset=utf-8" : "application/json";
  const address = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = address;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(address), 10_000);
}
