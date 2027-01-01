import { type Field, type Row, valueIn } from "./collection-view";

/** Home builds the file in the browser, so it has an end; an assistant can export more. */
export const MOST_ROWS = 10_000;

/**
 * A spreadsheet runs a cell that begins with one of these signs. It can cut this file at ";" or a
 * tab as well as at ",", so such a sign also counts where either of them, or a new line, stands
 * before it. Quotation marks and spaces between the two change nothing.
 */
const RUNS = /([\s;"]+|^)([=+\-@\uFF1D\uFF0B\uFF0D\uFF20]?)/gu;
const CUTS = /[;\t\n\v\f\r\u0085\u2028\u2029]/;
const asText = (text: string): string =>
  text.replace(RUNS, (all, before: string, sign: string, at: number) =>
    sign && (at === 0 || CUTS.test(before)) ? `${before}'${sign}` : all
  );

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return `"${value}"`;
  const text =
    typeof value === "string"
      ? value
      : Array.isArray(value) && value.every((part) => typeof part !== "object")
        ? value.join("; ")
        : JSON.stringify(value);
  return `"${asText(text).replaceAll('"', '""')}"`;
}

/** With a mark at the start, so that a spreadsheet reads letters such as "õ" rightly. */
export function csvOf(fields: readonly Field[], rows: readonly Row[]): string {
  const lines = [
    fields.map(({ name }) => csvCell(name)),
    ...rows.map((row) => fields.map(({ name }) => csvCell(valueIn(row, name)))),
  ];
  return `\uFEFF${lines.map((line) => line.join(",")).join("\r\n")}\r\n`;
}

export const jsonOf = (fields: readonly Field[], rows: readonly Row[]): string =>
  `${JSON.stringify(
    rows.map(({ values }) =>
      Object.fromEntries(
        fields.flatMap(({ name }) => (Object.hasOwn(values, name) ? [[name, values[name]]] : []))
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
