import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";

// Home's drop zone links to a section of the docs page by its anchor. The page shell and the
// link component are stood in for, since this runner loads no CSS or router.
before(() => {
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  mock.module("../../public-page", {
    namedExports: {
      ExomemPublicPage: ({ children }: { children: ReactNode }) =>
        createElement("main", null, children),
    },
  });
});
after(() => mock.reset());

it("the docs section that Home's drop zone links to exists", async () => {
  const { default: ExomemDocsPage } = await import("../page");
  const { EXPORT_GUIDE_ID } = await import("../export-guide");
  const html = renderToString(createElement(ExomemDocsPage));
  assert.match(html, new RegExp(`<h2 id="${EXPORT_GUIDE_ID}">Bring your exports</h2>`));
});
