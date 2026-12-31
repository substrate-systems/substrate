import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";

const ADDRESS = "https://mcp.example.test/mcp";
const COPY = `<button>${ADDRESS}</button>`;

// Home's drop zone links to a section of the docs page by its anchor. The page shell, the link
// component and the parts with styles are stood in for, since this runner loads no CSS or router.
before(() => {
  process.env.EXOMEM_CLOUD_MCP_URL = ADDRESS;
  process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  const main = ({ children }: { children: ReactNode }) => createElement("main", null, children);
  const only = ({ children }: { children?: ReactNode }) => children;
  const copies = ({ text }: { text: string }) => createElement("button", null, text);
  mock.module("../../public-page", { namedExports: { ExomemPublicPage: main } });
  mock.module("../DocsFinder", {
    namedExports: { DocsFinder: only, DocsSearch: only, DocsStart: only },
  });
  mock.module("../CopyCode", { namedExports: { CopyCode: copies } });
  mock.module("../Command", { namedExports: { Command: copies } });
});
after(() => mock.reset());

async function docsHtml() {
  const { default: ExomemDocsPage } = await import("../page");
  return renderToString(createElement(ExomemDocsPage));
}

it("the docs section that Home's drop zone links to exists", async () => {
  const { EXPORT_GUIDE_ID } = await import("../export-guide");
  assert.match(
    await docsHtml(),
    new RegExp(`<section id="${EXPORT_GUIDE_ID}"><h2>Bring your exports</h2>`)
  );
});

it("each app has three to five steps, with one text to copy in them", async () => {
  const { CONNECT } = await import("../apps");
  const html = await docsHtml();
  for (const id of Object.values(CONNECT)) {
    const steps = html.split(`<section id="${id}">`)[1]?.match(/<ol>(.*?)<\/ol>/)?.[1] ?? "";
    const count = steps.split("<li>").length - 1;
    assert.ok(count >= 3 && count <= 5, `${id} has ${count} steps`);
    assert.equal(steps.split("<button>").length - 1, 1, `${id} has one text to copy`);
  }
  for (const id of [CONNECT.claude, CONNECT.chatgpt, CONNECT.another])
    assert.ok(html.split(`<section id="${id}">`)[1].split("</section>")[0].includes(COPY), id);
});

// A terminal without bracketed paste gives the lines after the first to the program that runs.
it("each text to copy is one line", async () => {
  const { COMMANDS, CHECK_SENTENCE } = await import("../commands");
  for (const text of [...Object.values(COMMANDS), CHECK_SENTENCE]) assert.doesNotMatch(text, /\n/);
});
