import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";

// Home's drop zone links to a section of the docs page by its anchor. The page shell, the link
// component and the parts with styles are stood in for, since this runner loads no CSS or router.
before(() => {
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  const main = ({ children }: { children: ReactNode }) => createElement("main", null, children);
  const only = ({ children }: { children?: ReactNode }) => children;
  mock.module("../../public-page", { namedExports: { ExomemPublicPage: main } });
  mock.module("../DocsFinder", {
    namedExports: { DocsFinder: only, DocsSearch: only, DocsStart: only },
  });
  mock.module("../CopyCode", { namedExports: { CopyCode: only } });
});
after(() => mock.reset());

it("the docs section that Home's drop zone links to exists", async () => {
  const { default: ExomemDocsPage } = await import("../page");
  const { EXPORT_GUIDE_ID } = await import("../export-guide");
  const html = renderToString(createElement(ExomemDocsPage));
  assert.match(html, new RegExp(`<section id="${EXPORT_GUIDE_ID}"><h2>Bring your exports</h2>`));
});
