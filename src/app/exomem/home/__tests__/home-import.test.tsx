import assert from "node:assert/strict";
import { after, afterEach, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";
import { createTarDecoder } from "modern-tar";
import { BlobWriter, TextReader, ZipWriter } from "@zip.js/zip.js/index-native.js";
import { importArchive, uploadOrigin } from "../../../../lib/exomem-hosted/cloud-import-envelope";
import {
  addToSelection,
  pickedFromFiles,
  selectImportFiles,
  selectionCollection,
} from "../../../../lib/exomem-hosted/cloud-import-selection";
import {
  browserStorageDouble,
  importApiDouble,
} from "../../../../lib/exomem-hosted/__tests__/browser-import-doubles";

// Home's import dialog runs for real against stand-ins for the browser's private storage, the
// import API with its storage parts, and the cell's filing view. Stylesheets are stood in for,
// since this runner loads no CSS.
before(() => {
  for (const path of [
    "../home.module.css",
    "../home-storage.module.css",
    "../home-import.module.css",
    "../../../../components/exomem/phone.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/IconButton.module.css",
    "../../../../components/exomem/Modal.module.css",
    "../../../../components/exomem/Transitions.module.css",
    "../../../../components/exomem/Notice.module.css",
    "../../../../components/exomem/Switch.module.css",
    "../../../../components/exomem/TextField.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
});
after(() => mock.reset());

// The timer that `until` waits with, also in a test that mocks the page's timers.
const realTimeout = setTimeout;

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  mock.timers.reset();
  await cleanup?.();
  cleanup = null;
});

/** Files as a folder picker gives them: each path starts with the folder's name. */
function folder(name: string, notes: number) {
  return Array.from({ length: notes }, (_, index) => {
    const file = new File([`Synthetic note ${index}. `.repeat(30)], `note-${index}.md`);
    Object.defineProperty(file, "webkitRelativePath", {
      value: `${name}/notes/note-${index}.md`,
    });
    return file;
  });
}

function photos(count: number) {
  return Array.from(
    { length: count },
    (_, index) =>
      new File([new Uint8Array(1000 + index)], `IMG_${String(index + 1).padStart(4, "0")}.HEIC`)
  );
}

const STAGED_ID = "0b8f5c1e-3f0a-4d55-9a57-6c0e2f8d1a42";

/** A C5 adopt import whose upload is staged, so Home reads the cell's filing view for it. */
function staged(api: ReturnType<typeof importApiDouble>) {
  api.rows.set(STAGED_ID, {
    import_id: STAGED_ID,
    kind: "adopt",
    declared_files: 41,
    declared_bytes: 4_200_000,
    requested_state: "uploaded",
    observed_state: "done",
    recipient: null,
    part_urls: null,
    urls_expire_at: null,
    error_code: null,
    ciphertext_sha256: "0".repeat(64),
    ciphertext_bytes: 4_300_000,
    created_at: "2026-11-25T09:00:00Z",
    updated_at: "2026-11-25T09:05:00Z",
  });
}

async function home(options: {
  quota?: number;
  api: ReturnType<typeof importApiDouble>;
  /** Labels an earlier page kept in this browser, by import ID. */
  labels?: Record<string, string>;
  /** The tab starts hidden, as a tab opened in the background does. */
  hidden?: boolean;
}) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/home",
  });
  // jsdom has no modal dialogs; the stand-in only opens and closes the element.
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
    close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
  const browser = browserStorageDouble(options.quota);
  for (const [importId, label] of Object.entries(options.labels ?? {}))
    browser
      .files("exomem-import-uploads", "account-SYNTH1")
      .set(`${importId}.label`, [new TextEncoder().encode(label)]);
  let visible = !options.hidden;
  if (options.hidden)
    Object.defineProperty(dom.window.document, "visibilityState", {
      configurable: true,
      get: () => (visible ? "visible" : "hidden"),
    });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: { userAgent: "synthetic", storage: browser.storage },
    requestAnimationFrame: () => 1,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: options.api.receive,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  dom.window.document.cookie = "exomem_csrf=synthetic";
  // React DOM reads the browser it runs in when it loads, so it loads after the globals.
  const { createRoot } = await import("react-dom/client");
  const { ImportProvider, ImportRow } = await import("../home-import");
  const root: Root = createRoot(dom.window.document.getElementById("mount")!);
  await act(async () =>
    root.render(
      <ImportProvider
        owner={{
          csrfToken: "synthetic",
          account: "SYNTH1",
          canStart: true,
          storage: null,
          onAccountLost: () => assert.fail("the account stays signed in"),
        }}
      >
        <ImportRow />
      </ImportProvider>
    )
  );
  cleanup = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  const text = () => dom.window.document.body.textContent ?? "";
  const button = (label: string) =>
    [...dom.window.document.querySelectorAll("button")].find(
      (element) =>
        element.textContent === label ||
        element.getAttribute("aria-label") === label ||
        // The row that opens the upload also says what it does now.
        element.querySelector("span > span")?.textContent === label
    );
  const until = async (ready: () => unknown, what: string, limit = 5_000) => {
    for (let waited = 0; waited < limit; waited += 20) {
      if (ready()) return;
      await act(() => new Promise((resolve) => realTimeout(resolve, 20)));
    }
    assert.fail(`waited for ${what}; the page said: ${text()}`);
  };
  const click = async (label: string) => {
    await until(() => button(label), `the "${label}" button`);
    await act(async () => button(label)!.click());
  };
  /** Chooses through the "Files to add" or "Folder to add" picker, as the browser fills it. */
  const choose = async (files: File[], picker: "Files to add" | "Folder to add") => {
    const selector = `input[aria-label="${picker}"]`;
    await until(() => dom.window.document.querySelector(selector), `the ${picker} input`);
    const input = dom.window.document.querySelector<HTMLInputElement>(selector)!;
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
  };
  const type = async (label: string, value: string) => {
    const field = [...dom.window.document.querySelectorAll("label")].find(
      (element) => element.textContent === label
    );
    const input = dom.window.document.getElementById(field!.htmlFor) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!;
    await act(async () => {
      setter.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const leftOut = () =>
    [...dom.window.document.querySelectorAll("details li")].map((item) => item.textContent);
  /** The person returns to the tab. */
  const show = async () => {
    visible = true;
    await act(async () =>
      dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"))
    );
  };
  const link = (label: string) =>
    [...dom.window.document.querySelectorAll("a")].find((element) => element.textContent === label);
  const filedProgress = () =>
    dom.window.document
      .querySelector('[role="progressbar"][aria-label="Filed"]')
      ?.getAttribute("aria-valuenow");
  /** The dialog's live regions: what a screen reader announces when its text changes. */
  const regions = () => [...dom.window.document.querySelectorAll('dialog [role="status"]')];
  return {
    browser,
    text,
    button,
    regions,
    link,
    until,
    click,
    choose,
    type,
    leftOut,
    show,
    filedProgress,
  };
}

it("closing the dialog keeps the import running, and a pause shows how to resume", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()), 1 << 20);
  const release = api.holdParts();
  const page = await home({ api });
  await page.click("Add files");
  await page.choose(folder("research", 12), "Folder to add");
  await page.click("Encrypt and upload");
  await page.until(() => page.text().includes("Uploading the encrypted copy…"), "the upload");

  await page.click("Close");
  await page.until(() => page.text().includes("Uploading:"), "the row's upload state");
  assert.equal(page.button("Close"), undefined);

  await page.click("Add files");
  await page.click("Pause");
  await page.until(
    () => page.text().includes("Paused. Parts already uploaded from this page are kept."),
    "the paused state"
  );
  assert.ok(page.button("Resume upload"));

  release();
  await page.click("Resume upload");
  await page.until(() => page.text().includes("Checking and staging your files."), "acceptance");
  const [row] = api.rows.values();
  assert.equal(row.requested_state, "uploaded");
  assert.equal(page.browser.files("exomem-import-uploads", "account-SYNTH1").size, 0);
});

it("the drop zone names the apps whose exports work and links to the docs steps, until something is chosen", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  const { EXPORT_GUIDE_HREF } = await import("../../(site)/docs/export-guide");
  const page = await home({ api });
  await page.click("Add files");
  assert.ok(
    page.text().includes("Exports from ChatGPT, Claude, Evernote, Gmail and Google Photos"),
    "the exports line"
  );
  assert.equal(page.link("How to export")?.getAttribute("href"), EXPORT_GUIDE_HREF);

  await page.choose(photos(2), "Files to add");
  await page.until(() => page.text().includes("2 files"), "the chosen files");
  assert.equal(page.link("How to export"), undefined);
});

it("twelve photos from a phone's picker show twelve files and their total, and all twelve are sent", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  const page = await home({ api });
  await page.click("Add files");
  const chosen = photos(12);
  await page.choose(chosen, "Files to add");
  const bytes = chosen.reduce((total, file) => total + file.size, 0);
  await page.until(
    () => page.text().includes(`12 files · ${(bytes / 1000).toFixed(1)} kB`),
    "totals"
  );
  await page.click("Encrypt and upload");
  await page.until(() => page.text().includes("Checking and staging your files."), "acceptance");
  const [row] = api.rows.values();
  // The archive also carries the series file, which asks the cell to file the import.
  assert.equal(row.declared_files, 13);
});

it("a labelled folder upload states the label and the device in the series file, and the folder names the collection", async () => {
  const identity = await generateIdentity();
  const api = importApiDouble(await identityToRecipient(identity), 1 << 20);
  const page = await home({ api });
  await page.click("Add files");
  await page.choose(folder("Workspace", 3), "Folder to add");
  await page.until(() => page.button("Encrypt and upload"), "the preflight");
  await page.type("Where is this from?", "Notion export");
  await page.click("Encrypt and upload");
  await page.until(() => page.text().includes("Checking and staging your files."), "acceptance");

  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const plaintext = await decrypter.decrypt(Buffer.concat(api.parts.map(({ bytes }) => bytes)));
  const reader = new Blob([Uint8Array.from(plaintext)])
    .stream()
    .pipeThrough(createTarDecoder())
    .getReader();
  const { value: first } = await reader.read();
  assert.equal(first!.header.name, ".exomem-series.json");
  assert.deepEqual(JSON.parse(await new Response(first!.body).text()), {
    label: "Workspace",
    paths: [0, 1, 2].map((index) => `Workspace/notes/note-${index}.md`),
    filing: "cell",
    origin: { label: "Notion export", device_family: "other", browser_family: "other" },
  });
  await reader.cancel();
  // The label travels only inside the encrypted archive, never in a request to Evermatter.
  assert.ok(!JSON.stringify(api.requests).includes("Notion export"));
});

it("a zip and two PDFs: the preflight counts the zip's entries under its folder and lists what it leaves out", async () => {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  await writer.add("plan.md", new TextReader("plan"));
  await writer.add("ideas.md", new TextReader("ideas"));
  await writer.add("private.txt", new TextReader("secret"), { password: "synthetic" });
  const zip = new File([await writer.close()], "notes.zip");
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  const page = await home({ api });
  await page.click("Add files");
  await page.choose(
    [zip, new File(["%PDF-1"], "contract.pdf"), new File(["%PDF-2"], "invoice.pdf")],
    "Files to add"
  );
  await page.until(() => page.button("Encrypt and upload"), "the preflight");
  assert.match(page.text(), /4 files · 21 bytes/);
  assert.match(page.text(), /notes\/notes\.zip2 files/);
  assert.match(page.text(), /Files2 files/);
  assert.match(page.text(), /Left out: 1 file/);
  assert.deepEqual(page.leftOut(), ["notes/private.txtEncrypted in the zip"]);
});

it("after a reload, an import without its report continues only from the same files chosen again, with its label", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  const picked = folder("research", 3);
  // The open import declared the archive this selection makes with its label: its series file
  // and files. The label is part of the series file, so only the same label matches.
  const parts = await addToSelection([], pickedFromFiles(picked));
  const archive = importArchive(
    selectImportFiles(parts, { gitignored: false }),
    selectionCollection(parts),
    uploadOrigin({ userAgent: "synthetic" }, "Notion export")
  );
  const importId = crypto.randomUUID();
  api.rows.set(importId, {
    import_id: importId,
    kind: "adopt",
    declared_files: archive.length,
    declared_bytes: archive.reduce((total, { file }) => total + file.size, 0),
    requested_state: "requested",
    observed_state: "key_ready",
    recipient: await identityToRecipient(await generateIdentity()),
    part_urls: null,
    urls_expire_at: null,
    error_code: null,
    ciphertext_sha256: null,
    ciphertext_bytes: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  });
  const page = await home({ api, labels: { [importId]: "Notion export" } });
  await page.click("Add files");
  await page.until(
    () => page.text().includes("Choose the same files again"),
    "the way to continue"
  );

  await page.choose(folder("research", 4), "Folder to add");
  await page.until(
    () => page.text().includes("This selection differs from the open import’s."),
    "the mismatch"
  );
  assert.equal(page.button("Encrypt and continue"), undefined);

  // Removing the wrong pick and choosing the same folder again continues the import.
  await page.click("×");
  await page.choose(picked, "Folder to add");
  await page.click("Encrypt and continue");
  await page.until(() => page.text().includes("Checking and staging your files."), "acceptance");
  assert.equal(api.rows.size, 1);
  assert.equal(api.rows.get(importId)?.requested_state, "uploaded");
});

it("a selection whose encrypted copy cannot fit in this browser is refused before an import exists", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  const page = await home({ api, quota: 2_000 });
  await page.click("Add files");
  await page.choose(folder("research", 5), "Folder to add");
  await page.until(() => page.text().includes("The encrypted copy needs"), "the refusal");
  assert.match(page.text(), /this browser can store 2 kB more for this site/);
  assert.equal(page.button("Encrypt and upload"), undefined);
  assert.ok(!api.requests.some(({ body }) => body?.kind === "adopt"));
});

// Records as Home's filing route passes them on, in the shape settled with the cell.
const working = {
  state: "working",
  as_of: "2026-11-25T10:00:00Z",
  progress: {
    total: 40,
    filed: 12,
    skipped_duplicates: 1,
    failed: 0,
    left_out: 1,
    remaining: 26,
  },
  left_out: null,
  stop: null,
  needs: [],
  rate: null,
};

const parked = (stop: string, needs: unknown[]) => ({
  ...working,
  state: "parked",
  stop: { code: stop, reason: "The cell's own words for agents." },
  needs,
  person: [{ need: "free_space", text: "The cell's own words for agents." }],
});

it("the Filed progress bar excludes duplicates and files left out", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  api.answerFiling(() => ({ state: "live", filing: working }));
  const page = await home({ api });
  await page.click("Add files");
  await page.until(() => page.filedProgress() !== undefined, "the Filed progress bar");
  assert.equal(page.filedProgress(), "30");
});

// The filing panel branches on the cell's state; each case is one answer and what it must show.
const filingCases: { name: string; answer: unknown; shows: string[]; hides: string[] }[] = [
  {
    name: "working, with a time left only at the cell's measured rate",
    answer: {
      state: "live",
      filing: { ...working, rate: { files_per_minute: 24, over_calls: 3 } },
    },
    shows: [
      "Filing · 12 of 40 files filed · 1 left out",
      "Filed12 of 40 files",
      "Remaining26",
      "Left out1",
      "Time left at the measured rateabout 1 min",
    ],
    hides: ["Copy review instructions", "Failed"],
  },
  {
    name: "working before the cell knows the stage's size: no denominator, no remaining, no time",
    answer: {
      state: "live",
      filing: {
        ...working,
        progress: { ...working.progress, total: null, remaining: null, left_out: 0 },
        rate: { files_per_minute: 24, over_calls: 3 },
      },
    },
    shows: ["Filing · 12 files filed", "Filed12 files"],
    hides: [" of ", "Remaining", "Time left", "left out"],
  },
  {
    name: "working before the cell has reported counts",
    answer: { state: "live", filing: { ...working, progress: null } },
    shows: ["Filing · counts not reported yet", "Counts not reported yet"],
    hides: ["Filed", "Remaining", "Already there"],
  },
  {
    name: "paused for free space, with the space it needs and the next step",
    answer: {
      state: "live",
      filing: parked("INSUFFICIENT_SPACE", [{ need: "free_space", bytes: 1_288_490_188 }]),
    },
    shows: ["Filing paused: vault full", "Needs 1.3 GB more free space. Add storage or remove"],
    hides: ["Import ID", "The cell's own words"],
  },
  {
    name: "paused for free space of a size the cell does not know",
    answer: {
      state: "live",
      filing: parked("INSUFFICIENT_SPACE", [{ need: "free_space", bytes: null }]),
    },
    shows: ["Filing paused: vault full", "Add storage or remove files to continue."],
    hides: ["Needs ", "0 bytes"],
  },
  {
    name: "paused for a reason only support can clear, with the reference",
    answer: {
      state: "live",
      filing: parked("IMPORT_RECOVERY_UNRESOLVED", [{ need: "support" }]),
    },
    shows: ["Filing paused: needs support", "Import ID", "IMPORT_RECOVERY_UNRESOLVED"],
    hides: ["The cell's own words"],
  },
  {
    name: "paused on a read-only cell: worded by Home, with no next step to take",
    answer: {
      state: "live",
      filing: parked("CLOUD_CELL_READ_ONLY", [{ need: "read_only" }]),
    },
    shows: ["Filing paused: read-only"],
    hides: ["Contact support", "Import ID", "CLOUD_CELL_READ_ONLY"],
  },
  {
    name: "paused by a code Home does not know, which the reference names",
    answer: { state: "live", filing: parked("MUTATION_BUSY", []) },
    shows: ["Filing paused", "Contact support with the import ID.", "MUTATION_BUSY"],
    hides: ["Filing paused:"],
  },
  {
    name: "a cell that cannot answer now",
    answer: { state: "unavailable", reason: "CELL_NOT_READY" },
    shows: ["Filing status unavailable: Evermatter is starting"],
    hides: ["Filed", "Copy review instructions"],
  },
  {
    name: "an older cell without the filer, which keeps the assistant prompt",
    answer: { state: "not_offered" },
    shows: ["Files staged.", "Copy review instructions", "Staged originals4.2 MB"],
    hides: ["Filed", "Filing paused", "Filing not started"],
  },
];

for (const { name, answer, shows, hides } of filingCases) {
  it(`the cell's filing: ${name}`, async () => {
    const api = importApiDouble(await identityToRecipient(await generateIdentity()));
    staged(api);
    api.answerFiling(() => answer);
    const page = await home({ api });
    await page.click("Add files");
    await page.until(() => shows.every((text) => page.text().includes(text)), shows.join(" · "));
    for (const text of hides) assert.ok(!page.text().includes(text), `shows "${text}"`);
  });
}

// One row of the cell's `exports`: a ChatGPT export of 30 conversations that is still filing.
const chats = {
  format: "chatgpt-conversations",
  label: "ChatGPT conversations",
  item_names: { one: "ChatGPT conversation", other: "ChatGPT conversations" },
  items: 30,
  in_vault: null as number | null,
  failed: 0,
  skipped: 0,
  reading: false,
  partial: false,
};
const filed = {
  ...working,
  state: "done",
  progress: {
    ...working.progress,
    total: 37,
    filed: 37,
    skipped_duplicates: 0,
    left_out: 0,
    remaining: 0,
  },
};
/** A finished import that left out `total` entries, `files` of them files; without `files`, as an earlier server says it. */
const leftOut = (total: number, files?: number) => ({
  ...filed,
  progress: { ...filed.progress, left_out: total },
  left_out: { by_reason: { outside_run: total }, items: [], truncated: true, files },
});

const exportCases: { name: string; filing: unknown; shows: string[]; hides: string[] }[] = [
  {
    name: "still being read",
    filing: { ...working, exports: [{ ...chats, items: 1204, reading: true }] },
    shows: [
      "Filing · Found 1,204 ChatGPT conversations so far · 12 of 40 files filed",
      "FilingFound 1,204 ChatGPT conversations so far",
      "Filed12 of 40 files",
    ],
    hides: ["in your Evermatter", "could not be read"],
  },
  {
    name: "read and still filing",
    filing: { ...working, exports: [chats] },
    shows: ["Found 30 ChatGPT conversations", "Filed12 of 40 files"],
    hides: ["so far", "in your Evermatter"],
  },
  {
    name: "before the first item, which says nothing of the export",
    filing: { ...working, exports: [{ ...chats, items: 0, reading: true }] },
    shows: ["Filing · 12 of 40 files filed"],
    hides: ["Found", "ChatGPT"],
  },
  {
    name: "paused, with what was found and the next step",
    filing: {
      ...parked("INSUFFICIENT_SPACE", [{ need: "free_space", bytes: null }]),
      exports: [chats],
    },
    shows: ["Filing paused: vault full", "Found 30 ChatGPT conversations"],
    hides: ["in your Evermatter"],
  },
  {
    name: "done, with every conversation in",
    filing: { ...filed, exports: [{ ...chats, in_vault: 30 }] },
    shows: ["30 ChatGPT conversations are in your Evermatter", "Filed37 of 37 files"],
    hides: ["Found", "could not be read", "left out", "Filed 37", "Already there"],
  },
  {
    name: "done, with one conversation in all",
    filing: { ...filed, exports: [{ ...chats, items: 1, in_vault: 1 }] },
    shows: ["1 ChatGPT conversation is in your Evermatter"],
    hides: ["conversations"],
  },
  {
    name: "done, with some unreadable and some left out",
    filing: { ...filed, exports: [{ ...chats, in_vault: 27, failed: 2 }] },
    shows: [
      "27 of 30 ChatGPT conversations are in your Evermatter",
      "2 ChatGPT conversations could not be read · 1 ChatGPT conversation left out",
    ],
    hides: ["Found"],
  },
  {
    name: "done, with none in",
    filing: { ...filed, exports: [{ ...chats, in_vault: 0, failed: 30 }] },
    shows: [
      "None of the 30 ChatGPT conversations are in your Evermatter · 30 ChatGPT conversations could not be read",
    ],
    hides: ["Found", "so far", "left out"],
  },
  {
    name: "done, with its only conversation not in",
    filing: { ...filed, exports: [{ ...chats, items: 1, in_vault: 0, failed: 1 }] },
    shows: ["The ChatGPT conversation is not in your Evermatter"],
    hides: ["Found", "None"],
  },
  {
    name: "done, with every conversation in and other files left out",
    filing: { ...leftOut(12, 12), exports: [{ ...chats, in_vault: 30 }] },
    shows: [
      "30 ChatGPT conversations are in your Evermatter · 12 other files left out",
      "Left out: 12 files",
    ],
    hides: ["could not be read"],
  },
  {
    name: "done, with unreadable and skipped items apart from the left-out files",
    filing: { ...leftOut(6, 3), exports: [{ ...chats, in_vault: 29, failed: 1, skipped: 2 }] },
    shows: [
      "29 of 30 ChatGPT conversations are in your Evermatter · 1 ChatGPT conversation could not be read · 2 ChatGPT conversations skipped · 3 other files left out",
      "Left out: 6 files and items",
    ],
    hides: [],
  },
  {
    name: "done, with a conversation and other files left out",
    filing: { ...leftOut(5, 4), exports: [{ ...chats, in_vault: 29 }] },
    shows: [
      "1 ChatGPT conversation left out · 4 other files left out",
      "Left out: 5 files and items",
    ],
    hides: [],
  },
  {
    name: "done, with skipped messages alone",
    filing: { ...leftOut(3, 0), exports: [{ ...chats, in_vault: 30, skipped: 3 }] },
    shows: ["3 ChatGPT conversations skipped", "Left out: 3 items"],
    hides: ["other file", "3 files"],
  },
  {
    name: "done, left out by a server that does not say how many are files",
    filing: { ...leftOut(3), exports: [{ ...chats, in_vault: 30 }] },
    shows: [
      "30 ChatGPT conversations are in your Evermatter · 3 left out",
      "Left out: 3Not listed",
    ],
    hides: ["3 files", "other file", "3 items"],
  },
  {
    name: "done, left out by a server of an earlier version",
    filing: leftOut(3),
    shows: ["Filed 37 of 37 files · 3 left out", "Left out: 3Not listed"],
    hides: ["3 files", "3 items"],
  },
  {
    name: "done, with an export cut off before its end",
    filing: { ...leftOut(1, 0), exports: [{ ...chats, in_vault: 30, partial: true }] },
    shows: [
      "30 ChatGPT conversations are in your Evermatter · Not read to the end: ChatGPT conversations",
      "Left out: 1 file or item",
    ],
    hides: ["1 left out", "other file", "in all"],
  },
  {
    name: "done, with an export cut off before its first item",
    filing: { ...leftOut(1, 0), exports: [{ ...chats, items: 0, in_vault: 0, partial: true }] },
    shows: ["Filed 37 of 37 files · Not read to the end: ChatGPT conversations"],
    hides: ["1 left out", "in your Evermatter", "None"],
  },
  {
    name: "done, with an import that was there before",
    filing: {
      ...filed,
      progress: { ...filed.progress, filed: 0, skipped_duplicates: 37 },
      exports: [{ ...chats, in_vault: 30 }],
    },
    shows: [
      "30 ChatGPT conversations are in your Evermatter",
      "Filed0 of 37 files",
      "Already there, not added again37 files",
    ],
    hides: ["left out"],
  },
  {
    name: "a count of items in before filing is done, which Home does not state",
    filing: { ...working, exports: [{ ...chats, in_vault: 30 }] },
    shows: ["Found 30 ChatGPT conversations"],
    hides: ["in your Evermatter"],
  },
  {
    name: "done, with two exports, one of a format that names no items",
    filing: {
      ...filed,
      exports: [
        { ...chats, in_vault: 30 },
        { ...chats, format: "club", label: "Club mail", item_names: null, items: 5, in_vault: 5 },
      ],
    },
    shows: [
      "30 ChatGPT conversations are in your Evermatter · 5 items from Club mail are in your Evermatter",
      "30 ChatGPT conversations are in your Evermatter\n5 items from Club mail are in your Evermatter",
    ],
    hides: ["Found"],
  },
  {
    name: "counts in a shape Home does not know, which leave the file counts as they are",
    filing: { ...filed, exports: [{ format: "chatgpt-conversations", items: "thirty" }] },
    shows: ["Filed 37 of 37 files"],
    hides: ["ChatGPT", "in your Evermatter", "cannot read"],
  },
  {
    name: "a server of an earlier version, which sends no counts of an export",
    filing: filed,
    shows: ["Filed 37 of 37 files"],
    hides: ["Found", "in your Evermatter", "Filed37"],
  },
];

for (const { name, filing, shows, hides } of exportCases) {
  it(`an app export's items: ${name}`, async () => {
    const api = importApiDouble(await identityToRecipient(await generateIdentity()));
    staged(api);
    api.answerFiling(() => ({ state: "live", filing }));
    const page = await home({ api });
    await page.click("Add files…");
    await page.until(() => shows.every((text) => page.text().includes(text)), shows.join(" · "));
    for (const text of hides) assert.ok(!page.text().includes(text), `shows "${text}"`);
  });
}

for (const [name, exports, end] of [
  [
    "an app export",
    [{ ...chats, in_vault: 30 }],
    "30 ChatGPT conversations are in your Evermatter",
  ],
  ["plain files", [], "Filed 37 of 37 files"],
] as const) {
  it(`the end of filing changes the text of the status region that is there: ${name}`, async () => {
    const api = importApiDouble(await identityToRecipient(await generateIdentity()));
    staged(api);
    let filing: unknown = { ...working, exports: exports.map(() => chats) };
    api.answerFiling(() => ({ state: "live", filing }));
    mock.timers.enable({ apis: ["setTimeout"] }); // before the page sets its first timer
    const page = await home({ api });
    await page.click("Add files…");
    const regions = () => page.regions().map((region) => region.textContent);
    await page.until(() => regions().includes("Filing"), "the filing state");
    const before = page.regions();
    filing = { ...filed, exports };
    mock.timers.tick(5_000); // to the next read of an open dialog
    await page.until(() => regions().includes(end), "the end of filing");
    assert.deepEqual(regions(), [end]);
    assert.equal(before.length, 1);
    assert.ok(page.regions()[0] === before[0], "the status region was replaced");
  });
}

const wakes = (api: ReturnType<typeof importApiDouble>) =>
  api.requests.filter(({ body }) => body?.call === "wake").length;

it("a stage the filer has not met is woken once, and the wake's record is shown", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  // Once woken, the cell has a record for the stage.
  let woken = false;
  api.answerFiling((_id, call) => {
    woken ||= call === "wake";
    return woken
      ? { state: "live", filing: working }
      : { state: "live", filing: { state: "unknown", stop: null, needs: [] } };
  });
  const page = await home({ api });
  await page.click("Add files");
  await page.until(() => page.text().includes("Filed12 of 40 files"), "the woken record");
  assert.equal(wakes(api), 1);
});

it("a wake that gets no record keeps the read's view: filing not started, with no counts", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  api.answerFiling((_id, call) =>
    call === "wake"
      ? { state: "unavailable", reason: "CELL_UNREACHABLE" }
      : { state: "live", filing: { state: "unknown", stop: null, needs: [] } }
  );
  const page = await home({ api });
  await page.click("Add files");
  await page.until(() => page.text().includes("Filing not started"), "the unknown state");
  assert.equal(wakes(api), 1);
  assert.ok(!page.text().includes("Filed"));
});

it("an ended login is registered again by Home, which then shows filing carry on", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  let woken = false;
  api.answerFiling((_id, call) => {
    woken ||= call === "wake";
    return woken
      ? { state: "live", filing: working }
      : { state: "live", filing: parked("IMPORT_FILING_LOGIN_ENDED", [{ need: "login" }]) };
  });
  const page = await home({ api });
  await page.click("Add files");
  await page.until(() => page.text().includes("Filed12 of 40 files"), "filing again");
  assert.equal(wakes(api), 1);
  assert.ok(!page.text().includes("Filing paused"));
});

it("a login the wake cannot register again leaves filing paused for the person's sign-in", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  api.answerFiling(() => ({
    state: "live",
    filing: parked("IMPORT_FILING_LOGIN_ENDED", [{ need: "login" }]),
  }));
  const page = await home({ api });
  await page.click("Add files");
  await page.until(() => page.text().includes("Filing waits for your sign-in."), "the next step");
  assert.match(page.text(), /Filing paused: sign-in ended/);
  assert.equal(wakes(api), 1);
});

it("a hidden tab reads no filing until the person returns to it", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  api.answerFiling(() => ({ state: "live", filing: working }));
  const page = await home({ api, hidden: true });
  const filingReads = () =>
    api.requests.filter(({ path }) => path.startsWith("/api/evermatter/cloud/home/filing/")).length;
  await page.until(
    () => api.requests.some(({ path }) => path === "/api/evermatter/cloud/imports"),
    "the read that finds the staged import"
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
  assert.equal(filingReads(), 0);
  await page.show();
  await page.until(() => page.text().includes("Filing · 12 of 40 files filed"), "the row");
  assert.equal(filingReads(), 1);
});

it("filing is read again quickly only while the dialog shows it at work, and not at all once nothing on the page changes it", async () => {
  const { filingNextRead } = await import("../home-import-filing");
  const live = (filing: unknown) =>
    ({ state: "live", filing }) as Parameters<typeof filingNextRead>[0];
  const space = parked("INSUFFICIENT_SPACE", [{ need: "free_space", bytes: null }]);
  const cases: [string, Parameters<typeof filingNextRead>[0], boolean, number | null][] = [
    ["working, dialog open", live(working), true, 5_000],
    ["working, dialog closed", live(working), false, 30_000],
    ["paused for space, dialog open", live(space), true, 30_000],
    [
      "paused for a sign-in",
      live(parked("IMPORT_FILING_LOGIN_ENDED", [{ need: "login" }])),
      false,
      30_000,
    ],
    [
      "paused for support",
      live(parked("IMPORT_RECOVERY_UNRESOLVED", [{ need: "support" }])),
      true,
      null,
    ],
    [
      "paused on a read-only cell",
      live(parked("CLOUD_CELL_READ_ONLY", [{ need: "read_only" }])),
      true,
      30_000,
    ],
    ["paused with no need", live(parked("MUTATION_BUSY", [])), true, null],
    ["done", live({ ...working, state: "done" }), true, null],
    ["an older cell", { state: "not_offered" }, true, null],
    ["unavailable", { state: "unavailable", reason: "CELL_NOT_READY" }, true, 30_000],
    ["a failed read", null, true, 30_000],
  ];
  for (const [name, view, dialogOpen, next] of cases)
    assert.equal(filingNextRead(view, dialogOpen), next, name);
});

it("filing finishes without an assistant: the row and the dialog show the filed count and each left-out file's reason", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  api.answerFiling(() => ({
    state: "live",
    filing: {
      ...working,
      state: "done",
      as_of: "2026-11-25T10:05:00Z",
      progress: {
        total: 40,
        filed: 30,
        skipped_duplicates: 2,
        failed: 0,
        left_out: 8,
        remaining: 0,
      },
      left_out: {
        by_reason: { outside_run: 5, ineligible: 2, mystery_code: 1 },
        items: [
          { path: "Takeout/.DS_Store", code: "outside_run" },
          { path: "Takeout/setup.exe", code: "ineligible" },
          { path: "Takeout/odd.bin", code: "mystery_code" },
        ],
        truncated: true,
      },
    },
  }));
  const page = await home({ api });
  // The row says it before the dialog opens.
  await page.until(() => page.text().includes("Filed 30 of 40 files · 8 left out"), "the row");
  await page.click("Add files");
  await page.until(() => page.text().includes("Left out: 8"), "the left-out count");
  assert.deepEqual(page.leftOut(), [
    "Takeout/.DS_StoreHidden, or added after the scan",
    "Takeout/setup.exeFile type not supported",
    "Takeout/odd.binNot filed (mystery_code)",
  ]);
  assert.match(page.text(), /Not listed: 5/);
  assert.match(page.text(), /Hidden, or added after the scan5/);
  assert.match(page.text(), /Already there, not added again2 files/);
  assert.ok(!page.text().includes("Copy review instructions"));
  // Filing that has finished stops asking the cell, and a finished stage is not woken.
  const reads = api.requests.filter(({ path }) =>
    path.startsWith("/api/evermatter/cloud/home/filing/")
  );
  assert.ok(reads.length <= 2);
  assert.equal(wakes(api), 0);
});

it("a finished import whose size the cell does not know shows its filed count without a denominator", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  api.answerFiling(() => ({
    state: "live",
    filing: {
      ...working,
      state: "done",
      progress: { ...working.progress, total: null, remaining: null, filed: 30, left_out: 0 },
    },
  }));
  const page = await home({ api });
  await page.until(() => page.text().includes("Filed 30 files"), "the row");
  assert.ok(!page.text().includes(" of "));
  assert.ok(!page.text().includes("left out"));
});

it("with Home's owner channel not released, the staged upload keeps the assistant prompt", async () => {
  const api = importApiDouble(await identityToRecipient(await generateIdentity()));
  staged(api);
  const page = await home({ api });
  await page.click("Add files");
  await page.until(() => page.button("Copy review instructions"), "the assistant prompt");
});
