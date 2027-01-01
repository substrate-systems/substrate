/** The line that the memory puts on the page of an imported text, above the text itself. */
const COPIED_FROM =
  /^\s*(?:# [^\n]*\n\s*)?> Copied from `([^`\n]*)` by \w+ adoption\. The original remains unchanged\.\n/;
const TEXT_OPENS = /\n## Capture\n\n(`{3,})\n/;

/**
 * An imported text, apart from what the memory wrote about its file. The memory keeps the original
 * words between two fences that the text itself cannot hold; a first part has no closing fence yet.
 */
export function importedText(
  body: string
): { text: string; markdown: boolean; about: string } | null {
  const copied = COPIED_FROM.exec(body);
  const opens = copied && TEXT_OPENS.exec(body);
  if (!opens) return null;
  const closes = `\n${opens[1]}`;
  const rest = body.slice(opens.index + opens[0].length);
  const whole = rest.trimEnd();
  return {
    text: whole.endsWith(closes) ? whole.slice(0, -closes.length) : rest,
    markdown: /\.(?:md|markdown)$/i.test(copied[1]),
    about: body.slice(copied[0].length, opens.index),
  };
}
