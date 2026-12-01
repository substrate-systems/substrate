import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";

// Home's drop zone links to a section of the docs page by its anchor. Stylesheets, the page
// shell and the link component are stood in for, since this runner loads no CSS or router.
before(() => {
  for (const path of [
    "../../home/home.module.css",
    "../../home/home-import.module.css",
    "../../home/home-storage.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/Modal.module.css",
    "../../../../components/exomem/Transitions.module.css",
    "../../../../components/exomem/Notice.module.css",
    "../../../../components/exomem/IconButton.module.css",
    "../../../../components/exomem/Switch.module.css",
    "../../../../components/exomem/TextField.module.css",
  ])
    mock.module(path, { defaultExport: {} });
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

it("the docs section that Home's drop zone links to exists, with a guide link for each app", async () => {
  const { default: ExomemDocsPage } = await import("../page");
  const { EXPORT_GUIDE_HREF } = await import("../../home/home-import-picker");
  const html = renderToString(createElement(ExomemDocsPage));
  const anchor = EXPORT_GUIDE_HREF.split("#")[1];
  assert.match(html, new RegExp(`<h2 id="${anchor}">Bring your exports</h2>`));
  const section = html.split(`id="${anchor}"`)[1].split("<h2")[0];
  for (const app of ["ChatGPT", "Claude", "Evernote", "Gmail", "Google Photos"])
    assert.ok(section.includes(`<strong>${app}:</strong>`), `a part for ${app}`);
  assert.equal(section.match(/href="https:\/\//g)?.length, 6);
});
