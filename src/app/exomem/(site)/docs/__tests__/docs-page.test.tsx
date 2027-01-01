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

it("each way to connect an app has three to five steps, and each app one text to copy", async () => {
  const { CONNECT } = await import("../apps");
  const html = await docsHtml();
  for (const id of Object.values(CONNECT)) {
    const section = html.split(`<section id="${id}">`)[1]?.split("</section>")[0] ?? "";
    const ways = [...section.matchAll(/<ol>(.*?)<\/ol>/g)].map(([, steps]) => steps);
    // ChatGPT has the plugin first, and then the address for a person whose plugin does not work.
    assert.equal(ways.length, id === CONNECT.chatgpt ? 2 : 1, id);
    for (const steps of ways) {
      const count = steps.split("<li>").length - 1;
      assert.ok(count >= 3 && count <= 5, `${id} has ${count} steps`);
    }
    const last = ways[ways.length - 1];
    assert.equal(last.split("<button>").length - 1, 1, `${id} has one text to copy`);
    assert.equal(section.split("<button>").length - 1, 1, `${id} has it in its steps only`);
    if ([CONNECT.claude, CONNECT.chatgpt, CONNECT.another].some((one) => one === id))
      assert.ok(last.includes(COPY), id);
  }
});

// A terminal without bracketed paste gives the lines after the first to the program that runs.
it("each text to copy is one line", async () => {
  const { COMMANDS, CHECK_SENTENCE } = await import("../commands");
  for (const text of [...Object.values(COMMANDS), CHECK_SENTENCE]) assert.doesNotMatch(text, /\n/);
});
