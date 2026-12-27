import { mock } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { SummaryPoint } from "../../../reading/Opening";

let shellMocked = false;

/**
 * Renders the privacy page and returns the text of each heading, paragraph and list item, in
 * order, as a person sees it, after the points of the summary. The page shell and the link component are stood in for, since this
 * runner loads no CSS or router. `exportsEnabled` sets the release flag that decides whether Home offers the export.
 */
export async function renderPrivacyBlocks(exportsEnabled: boolean): Promise<string[]> {
  if (!shellMocked) {
    mock.module("next/link", {
      defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
        createElement("a", { href }, children),
    });
    mock.module("../../public-page", {
      namedExports: {
        ExomemPublicPage: ({
          drawing,
          start,
          children,
        }: {
          drawing: { summary: readonly SummaryPoint[] };
          start: ReactNode;
          children: ReactNode;
        }) =>
          createElement(
            "main",
            null,
            drawing.summary.map(({ title, detail }) =>
              createElement("p", { key: title }, title, ": ", detail)
            ),
            start,
            children
          ),
      },
    });
    shellMocked = true;
  }
  const { default: ExomemPrivacyPage } = await import("../page");
  const previous = process.env.EXOMEM_CLOUD_EXPORTS_ENABLED;
  process.env.EXOMEM_CLOUD_EXPORTS_ENABLED = exportsEnabled ? "true" : "false";
  try {
    const { document } = new JSDOM(renderToString(createElement(ExomemPrivacyPage))).window;
    for (const unseen of document.querySelectorAll("[hidden]")) unseen.remove();
    return [...document.querySelectorAll("h2, p, li")].map((element) => element.textContent ?? "");
  } finally {
    if (previous === undefined) delete process.env.EXOMEM_CLOUD_EXPORTS_ENABLED;
    else process.env.EXOMEM_CLOUD_EXPORTS_ENABLED = previous;
  }
}
