import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { sourceCopy } from "../copy";

// The source page, the not-found page and the frame of the flow pages run for real, down to the two
// database reads. This runner loads no CSS, so stylesheets and the drawings are stood in for.
const SRC = new URL("../../../../", import.meta.url);
const TOKEN = Buffer.alloc(32, 7).toString("base64url");
const SESSION = `evermatter_session=${TOKEN}`;
const RELEASE = "v0.203.1";
const REPOSITORY = "https://github.com/substrate-systems/evermatter";

let cookie: string | null = null;
let findSession: () => Promise<{ tenantId: string } | null>;
let readCell: () => Promise<{ rows: unknown[] }>;
let sessionReads = 0;

before(async () => {
  for (const folder of ["app/exomem/", "components/exomem/"])
    for (const file of readdirSync(new URL(folder, SRC), { recursive: true }) as string[])
      if (file.endsWith(".module.css"))
        mock.module(new URL(folder + file, SRC).href, { defaultExport: {} });
  for (const name of ["FlowField", "PairedTiles", "Wordmark", "ThemeToggle", "Mark"])
    mock.module(`../../../../components/exomem/${name}`, { namedExports: { [name]: () => null } });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  mock.module("next/headers", {
    namedExports: { headers: async () => new Headers(cookie === null ? undefined : { cookie }) },
  });
  const db = await import("@/lib/exomem-hosted/db");
  mock.module("@/lib/exomem-hosted/db", {
    namedExports: {
      ...db,
      findExomemSessionByDigest: () => {
        sessionReads += 1;
        return findSession();
      },
      executeExomemSql: () => readCell(),
    },
  });
});
beforeEach(() => {
  cookie = SESSION;
  sessionReads = 0;
  findSession = async () => ({ tenantId: "11111111-1111-4111-8111-111111111111" });
  readCell = async () => ({ rows: [{ running_release: RELEASE }] });
});
after(() => mock.reset());

const documentOf = (page: ReactNode) => new JSDOM(renderToString(page)).window.document;

async function sourcePage() {
  const { default: SourcePage } = await import("../../source/page");
  return documentOf(await SourcePage());
}

const linksOf = (page: Document) =>
  [...page.querySelectorAll("main p a")].map((link) => link.getAttribute("href"));

const footLink = (page: Document) =>
  [...page.querySelectorAll("a")].find((link) => link.textContent === sourceCopy.title);

/** The whole offer without a release: both repositories and the terms. */
const PLAIN = [
  REPOSITORY,
  "https://github.com/substrate-systems/substrate",
  `${REPOSITORY}/blob/main/docs/licensing/licence-change.md`,
];

describe("the source page", () => {
  it("shows the plain offer to a person who is signed out, and reads no session", async () => {
    cookie = null;
    const page = await sourcePage();
    assert.deepEqual(linksOf(page), PLAIN);
    assert.doesNotMatch(page.body.textContent!, /release (?:v|not)/);
    assert.equal(sessionReads, 0);
  });

  it("links the release that a signed-in owner's Evermatter runs", async () => {
    const page = await sourcePage();
    assert.deepEqual(linksOf(page), [`${REPOSITORY}/tree/${RELEASE}`, ...PLAIN.slice(1)]);
    assert.ok(page.body.textContent!.includes(`running release ${RELEASE}`));
  });

  it("shows the plain offer for a session that is not valid", async () => {
    findSession = async () => null;
    assert.deepEqual(linksOf(await sourcePage()), PLAIN);
    assert.equal(sessionReads, 1);
    cookie = "evermatter_session=not-a-token";
    assert.deepEqual(linksOf(await sourcePage()), PLAIN);
  });

  it("shows the plain offer when the database fails", async () => {
    readCell = async () => {
      throw new Error("the database is down");
    };
    assert.deepEqual(linksOf(await sourcePage()), PLAIN);
    findSession = async () => {
      throw new Error("the database is down");
    };
    assert.deepEqual(linksOf(await sourcePage()), PLAIN);
  });

  it("shows the plain offer when the database does not answer", { timeout: 9000 }, async () => {
    findSession = () => new Promise(() => {});
    assert.deepEqual(linksOf(await sourcePage()), PLAIN);
  });

  it("has no link to itself at its foot", async () => {
    assert.equal(footLink(await sourcePage()), undefined);
  });
});

describe("the source link at the foot", () => {
  it("leads to the offer from a flow page, in a new tab", async () => {
    const { JourneyPage } = await import("../JourneyPage");
    const link = footLink(documentOf(createElement(JourneyPage, { kind: "live", stepKey: "any" })));
    assert.equal(link?.getAttribute("href"), "/exomem/source");
    // A flow holds its step in the page, so the link must not leave it.
    assert.equal(link?.getAttribute("target"), "_blank");
  });

  it("leads to the product's own site from the not-found page, which any host can show", async () => {
    const switched = {
      EVERMATTER_SITE_ORIGIN: "https://evermatter.ai",
      EXOMEM_PUBLIC_BASE_URL: "https://evermatter.ai",
      EVERMATTER_PAGES_AT_ROOT: "1",
    };
    const previous = Object.keys(switched).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, switched);
    try {
      const { default: NotFound } = await import("../../not-found");
      const link = footLink(documentOf(createElement(NotFound)));
      assert.equal(link?.getAttribute("href"), "https://evermatter.ai/source");
    } finally {
      for (const [key, value] of previous)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  });
});
