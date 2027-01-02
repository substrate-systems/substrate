/**
 * What the upload page holds, and what its own script does, run against a stubbed page. The stub
 * drives a clock of its own, so a wait of minutes takes no time and each test names the seconds of
 * every read. The cases are those of the personal server's page, and the two things in which this
 * page differs: the limit from the cell's answers, and whose file it may call saved.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { EXOMEM_RATE_LIMITS } from "../../lib/exomem-hosted/rate-limit";
import { UPLOAD_PAGE, UPLOAD_PAGE_HEADERS, UPLOAD_PAGE_PATH } from "../cloud-upload-page";

type Row = { text: string; again: boolean; on: string[]; fields?: string[] };
type Answer = { state: string; text: string; again: unknown; max_bytes?: unknown };
/**
 * An answer is a JSON reply, `away` one with a server's fault, "lost" a broken connection, "silent"
 * a reply that never comes, "other" a reply that is not the page's, and `then` with `open` a new
 * link that comes while the reply is on its way.
 */
type Reply =
  | Answer
  | { away: Answer }
  | { then: Reply; open: string }
  | "lost"
  | "silent"
  | "other";
type PickedFile = { name: string; size: number };
/** Each step runs until nothing waits any more. */
type Step = { open: string } | { pick: PickedFile } | "send" | "copy";
type Run = {
  hash?: string;
  stored?: Record<string, string>;
  noStorage?: boolean;
  noClipboard?: boolean;
  steps?: Step[];
};

const CONTRACT = JSON.parse(
  readFileSync(resolve(process.cwd(), "contracts/upload-page-v1.json"), "utf8")
) as {
  token: { prefix: string };
  routes: { page: { path: string } };
  states: Record<string, Row[]>;
  times_seconds: Record<string, number> & { read_again: number[] };
  page_sentences: Record<string, string>;
  page_headers: Record<string, string>;
  limit_text: { examples: Record<string, string> };
  reasons: Record<string, string>;
};
const HTML = UPLOAD_PAGE.toString("utf8");
const WORDS = CONTRACT.page_sentences;
const TIMES = CONTRACT.times_seconds;
const KEY = "evermatter-upload-page";
const ORIGIN = "https://upload.example.test";
const TOKEN = `${CONTRACT.token.prefix}ab12.${"0a".repeat(32)}`;
const OTHER = `${CONTRACT.token.prefix}ab12.${"1b".repeat(32)}`;
const LIMIT = 50_000_000;
const PHOTO = { name: "photo.jpg", size: 4 };

const block = (name: "script" | "style") => {
  const found = [...HTML.matchAll(new RegExp(`<${name}>(.*?)</${name}>`, "gs"))];
  assert.equal(found.length, 1);
  return found[0][1];
};

function answer(state: string, { again, limit = LIMIT }: { again?: boolean; limit?: number } = {}) {
  const row = CONTRACT.states[state].find((each) => again === undefined || each.again === again);
  assert.ok(row);
  return {
    state,
    text: row.text
      .replace("{limit}", `${limit / 1_000_000} MB`)
      .replace("{reason}", CONTRACT.reasons.empty),
    again: row.again,
    ...(row.fields?.includes("max_bytes") ? { max_bytes: limit } : {}),
  };
}
const [READY, SAVED, UNKNOWN, ARRIVING, SAVING, ENDED, USED] = [
  "ready",
  "saved",
  "unknown",
  "arriving",
  "saving",
  "ended",
  "used",
].map((state) => answer(state));

function element(extra: object = {}) {
  return {
    hidden: false,
    disabled: false,
    value: "",
    selected: false,
    textContent: "",
    select() {
      this.selected = true;
    },
    ...extra,
  };
}

async function open(replies: Reply[], run: Run = {}) {
  const left = [...replies];
  const shown: string[] = [];
  const asked: Record<string, unknown>[] = [];
  const copied: string[] = [];
  const replaced: string[] = [];
  const store = new Map(Object.entries(run.stored ?? {}));
  const timers = new Map<number, { at: number; done: () => void }>();
  const listeners: Record<string, () => void> = {};
  let clock = 0;
  let count = 0;

  const file = { files: [] as PickedFile[], onchange: () => undefined as unknown };
  // A browser lets a script only empty a file input.
  Object.defineProperty(file, "value", {
    set(value) {
      if (value === "") file.files = [];
    },
  });
  const out = {};
  Object.defineProperty(out, "textContent", {
    set(value) {
      if (value) shown.push(value);
    },
  });
  const form = element({ hidden: true }) as ReturnType<typeof element> & {
    onsubmit: (event: object) => unknown;
  };
  const copy = element() as ReturnType<typeof element> & { onclick: () => unknown };
  const [picked, send, link] = [element(), element(), element({ hidden: true })];
  const elements: Record<string, object> = { form, file, picked, send, copy, link, out };

  const location = { hash: run.hash ?? `#${TOKEN}`, pathname: "/upload/send", origin: ORIGIN };
  const openLink = (hash: string) => {
    location.hash = hash;
    listeners.hashchange();
  };
  const replyWith = (next: Reply, signal: AbortSignal): Promise<object> => {
    if (next === "lost") return Promise.reject(new TypeError("network"));
    if (next === "silent")
      return new Promise((_, fail) => {
        signal.onabort = () => fail(new Error("aborted"));
      });
    if (next === "other")
      return Promise.resolve({ json: () => Promise.reject(new SyntaxError("not JSON")) });
    if ("then" in next) {
      openLink(next.open);
      return replyWith(next.then, signal);
    }
    return "away" in next
      ? Promise.resolve({ status: 503, json: async () => next.away })
      : Promise.resolve({ status: 200, json: async () => next });
  };
  const refuse = () => {
    throw new Error("no storage here");
  };
  const context = {
    location,
    AbortController,
    history: {
      replaceState(_state: unknown, _title: unknown, path: string) {
        replaced.push(path);
        location.hash = "";
      },
    },
    document: { getElementById: (id: string) => elements[id] },
    sessionStorage: run.noStorage
      ? { getItem: refuse, setItem: refuse, removeItem: refuse }
      : {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => store.set(key, value),
          removeItem: (key: string) => store.delete(key),
        },
    navigator: run.noClipboard
      ? {}
      : { clipboard: { writeText: async (value: string) => void copied.push(value) } },
    addEventListener: (name: string, listener: () => void) => {
      listeners[name] = listener;
    },
    setTimeout: (done: () => void, after: number) => {
      timers.set(++count, { at: clock + after, done });
      return count;
    },
    clearTimeout: (id: number) => timers.delete(id),
    FormData: class {
      fields: unknown[] = [];
      append(name: string, value: string | PickedFile) {
        this.fields.push([name, typeof value === "string" ? value : value.name]);
      }
    },
    fetch: (
      path: string,
      request: {
        method?: string;
        headers: object;
        body?: { fields: unknown[] };
        signal: AbortSignal;
      }
    ) => {
      const { method = "GET", headers, body } = request;
      asked.push({
        at: clock / 1000,
        path,
        method,
        headers: { ...headers },
        ...(body ? { fields: body.fields } : {}),
      });
      const next = left.shift();
      assert.ok(next, "the page asked more often than the test answers");
      return replyWith(next, request.signal);
    },
  };
  const settle = async () => {
    for (;;) {
      await new Promise((done) => setImmediate(done));
      if (!timers.size) return;
      const [id, timer] = [...timers].reduce((first, next) =>
        next[1].at < first[1].at ? next : first
      );
      timers.delete(id);
      clock = timer.at;
      timer.done();
    }
  };

  runInNewContext(block("script"), context);
  await settle();
  for (const step of run.steps ?? []) {
    if (step === "send") void form.onsubmit({ preventDefault() {} });
    else if (step === "copy") void copy.onclick();
    else if ("open" in step) openLink(step.open);
    else {
      file.files = [step.pick];
      file.onchange();
    }
    await settle();
  }
  assert.deepEqual(left, [], "the page asked less often than the test answers");
  return {
    shown,
    asked,
    copied,
    replaced,
    link,
    out: shown.at(-1),
    form: !form.hidden,
    picked: picked.textContent,
    ready: !send.disabled,
    copy: copy.textContent,
    store: Object.fromEntries(store),
    times: asked.map(({ at }) => at),
    tokens: asked.map(({ headers }) => (headers as { Authorization: string }).Authorization),
  };
}

describe("the bytes of the upload page", () => {
  it("are the contract's, name no link and admit only the page's own script and style", () => {
    const { "Content-Security-Policy": policy, ...headers } = UPLOAD_PAGE_HEADERS;
    const hash = (name: "script" | "style") =>
      `'sha256-${createHash("sha256").update(block(name)).digest("base64")}'`;

    assert.equal(UPLOAD_PAGE_PATH, CONTRACT.routes.page.path);
    assert.ok(!HTML.includes(CONTRACT.token.prefix));
    assert.deepEqual(Object.fromEntries(policy.split("; ").map((part) => part.split(/ (.*)/))), {
      "default-src": "'none'",
      "script-src": hash("script"),
      "style-src": hash("style"),
      "connect-src": "'self'",
      "form-action": "'none'",
      "base-uri": "'none'",
      "frame-ancestors": "'none'",
    });
    assert.deepEqual(headers, {
      ...CONTRACT.page_headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(UPLOAD_PAGE.length),
    });
    // Nothing loads from an address, and no handler or style stands outside the two blocks.
    const markup = HTML.replace(block("script"), "").replace(block("style"), "");
    assert.doesNotMatch(markup, /\b(?:src|href|action|style|on\w+)=/);
    assert.doesNotMatch(block("script"), /innerHTML/);
  });

  it("show only the contract's sentences", () => {
    const markup = HTML.replace(block("script"), "").replace(block("style"), "");
    const parts = markup.split(/<[^>]*>/).map((part) => part.trim());

    assert.deepEqual(
      new Set(parts.filter(Boolean)),
      new Set([
        "Evermatter",
        ...["whose", "sensitive", "pick", "send", "no_picker", "copy"].map((key) =>
          WORDS[key].replaceAll("'", "&#x27;")
        ),
      ])
    );
  });
});

describe("the script of the upload page", () => {
  it("shows the form and, after a send, the answer's words", async () => {
    const page = await open([READY, SAVED], { steps: [{ pick: PHOTO }, "send"] });

    assert.deepEqual(page.shown, [READY.text, WORDS.sending, SAVED.text]);
    assert.equal(page.picked, PHOTO.name);
    assert.equal(page.form, false);
    const headers = { Authorization: `Bearer ${TOKEN}` };
    assert.deepEqual(page.asked, [
      { at: 0, path: "send/status", method: "GET", headers },
      {
        at: 0,
        path: "../upload",
        method: "POST",
        headers,
        fields: [
          ["filename", PHOTO.name],
          ["file", PHOTO.name],
        ],
      },
    ]);
    // The address lost the token at once, and the tab keeps it no longer than the link is open.
    assert.deepEqual(page.replaced, ["/upload/send"]);
    assert.deepEqual(page.store, {});
  });

  it("sends nothing before a file is picked", async () => {
    const page = await open([READY], { steps: ["send"] });

    assert.ok(page.form && !page.ready);
    assert.equal(page.asked.length, 1);
  });

  it("goes on with the token of the tab after a reload", async () => {
    const { store } = await open([READY]);
    assert.deepEqual(JSON.parse(store[KEY]), { token: TOKEN, sent: false });

    const page = await open([READY], { hash: "", stored: store });

    assert.deepEqual(page.tokens, [`Bearer ${TOKEN}`]);
    assert.ok(page.form);
  });

  it("asks for the link again when it has no token", async () => {
    for (const run of [{}, { noStorage: true }, { stored: { [KEY]: "{" } }]) {
      const page = await open([], { hash: "", ...run });

      assert.deepEqual(page.shown, [WORDS.no_token]);
      assert.ok(!page.form && !page.asked.length);
    }
  });

  it("can send in a browser without storage", async () => {
    const page = await open([READY, SAVED], {
      noStorage: true,
      steps: [{ pick: PHOTO }, "send"],
    });

    assert.equal(page.out, SAVED.text);
  });

  it("lets a new link in the same tab replace the old one", async () => {
    // The late answer about the old link must not stand under the new one.
    const page = await open([{ then: SAVED, open: `#${OTHER}` }, READY]);

    assert.deepEqual(page.tokens, [`Bearer ${TOKEN}`, `Bearer ${OTHER}`]);
    assert.equal(page.out, READY.text);
    assert.ok(page.form);
    assert.deepEqual(JSON.parse(page.store[KEY]), { token: OTHER, sent: false });
  });

  it("does not send the file that was chosen for an earlier link", async () => {
    const page = await open([READY, READY], {
      steps: [{ pick: PHOTO }, "copy", { open: `#${OTHER}` }, "send"],
    });

    assert.deepEqual(
      page.asked.map(({ method }) => method),
      ["GET", "GET"]
    );
    assert.ok(page.form && !page.ready);
    assert.equal(page.picked, "");
    assert.equal(page.copy, WORDS.copy);
  });

  it("keeps the chosen file when the same link opens again", async () => {
    const page = await open([READY, READY], { steps: [{ pick: PHOTO }, { open: `#${TOKEN}` }] });

    assert.ok(page.ready);
    assert.equal(page.picked, PHOTO.name);
  });

  it("reads again after a lost answer until the file is settled", async () => {
    const page = await open([READY, "lost", ARRIVING, SAVING, SAVED], {
      steps: [{ pick: PHOTO }, "send"],
    });

    assert.deepEqual(
      page.shown,
      [READY.text, WORDS.sending].concat([UNKNOWN, UNKNOWN, UNKNOWN, USED].map(({ text }) => text))
    );
    // 2 s and 5 s after the lost answer, and the waits start again when the last byte has come.
    assert.deepEqual(page.times, [0, 0, 2, 5, 7]);
  });

  it("gives an unknown end up after the contract's reads", async () => {
    for (const lost of ["lost", "other", UNKNOWN] as const) {
      const page = await open([READY, ...Array<Reply>(6).fill(lost)], {
        steps: [{ pick: PHOTO }, "send"],
      });

      assert.deepEqual(page.times, [0, 0, ...TIMES.read_again]);
      assert.equal(page.out, WORDS.give_up);
      assert.equal(page.form, false);
      // A later load of the page looks again.
      assert.deepEqual(JSON.parse(page.store[KEY]), { token: TOKEN, sent: true });
    }
  });

  it("follows a long arrival for as long as one send may take", async () => {
    const reads = [0, ...TIMES.read_again];
    while (reads.at(-1)! + TIMES.read_again_while_arriving <= TIMES.longest_send)
      reads.push(reads.at(-1)! + TIMES.read_again_while_arriving);

    const page = await open(reads.map(() => ARRIVING));

    assert.deepEqual(page.times, reads);
    assert.equal(page.out, WORDS.give_up);
  });

  it("waits for a server without an end while nothing was sent", async () => {
    for (const lost of ["lost", "other", { away: UNKNOWN }] as const) {
      const page = await open([...Array<Reply>(70).fill(lost), READY]);

      assert.deepEqual(page.shown, [
        ...Array<string>(70).fill(WORDS.unknown_before_send),
        READY.text,
      ]);
      assert.ok(page.form);
      assert.deepEqual(page.times.slice(0, 8), [0, 2, 5, 10, 20, 40, 100, 160]);
      // No `longest_send` ends this wait.
      assert.ok((page.times.at(-1) as number) > TIMES.longest_send);
    }
  });

  it("tells an unknown file of another tab from a server that cannot be reached", async () => {
    const page = await open([...Array<Reply>(8).fill("lost"), ...Array<Reply>(6).fill(UNKNOWN)]);

    assert.deepEqual(page.shown, [
      ...Array<string>(8).fill(WORDS.unknown_before_send),
      ...Array<string>(5).fill(UNKNOWN.text),
      WORDS.give_up,
    ]);
  });

  it("asks after a reload what became of a file that was sent", async () => {
    const page = await open([UNKNOWN, SAVED], {
      hash: "",
      stored: { [KEY]: JSON.stringify({ token: TOKEN, sent: true }) },
    });

    // It never heard the answer to its own send, so the saved file may be another tab's.
    assert.deepEqual(page.shown, [UNKNOWN.text, USED.text]);
    assert.deepEqual(page.store, {});
  });

  it("never calls another tab's file its own", async () => {
    for (const met of [ARRIVING, SAVING, UNKNOWN])
      for (const end of [SAVED, answer("held")]) {
        const page = await open([READY, met, SAVING, end], { steps: [{ pick: PHOTO }, "send"] });

        assert.deepEqual(page.shown.slice(2), [UNKNOWN.text, UNKNOWN.text, USED.text]);
        assert.equal(page.form, false);
        assert.deepEqual(page.store, {});

        // The same when the page is loaded again while it follows the link.
        const again = await open([end], {
          hash: "",
          stored: { [KEY]: JSON.stringify({ token: TOKEN, sent: true }) },
        });
        assert.deepEqual(again.shown, [USED.text]);
      }
  });

  it("offers the send again when the other tab's file was not saved", async () => {
    for (const still of [answer("not_saved", { again: true }), READY]) {
      const page = await open([READY, ARRIVING, still, SAVED], {
        steps: [{ pick: PHOTO }, "send", "send"],
      });

      assert.deepEqual(page.shown.slice(2), [UNKNOWN.text, still.text, WORDS.sending, SAVED.text]);
      assert.equal(page.asked.filter(({ method }) => method === "POST").length, 2);
    }
  });

  it("says in a tab that sent nothing what became of the link's file", async () => {
    for (const end of [SAVED, answer("held")])
      assert.deepEqual((await open([SAVING, end])).shown, [SAVING.text, end.text]);
  });

  it("asks at most 14 times in a minute for one send, within the limit of its link", async () => {
    let most = 0;
    // The waits start again when a server answers, at a send, and when the last byte has arrived.
    for (let away = 0; away <= 6; away += 1)
      for (let arriving = 0; arriving <= 6; arriving += 1)
        for (let saving = 0; saving <= 5; saving += 1) {
          const { times } = await open(
            [
              ...Array<Reply>(away).fill({ away: UNKNOWN }),
              READY,
              ...Array<Reply>(arriving).fill(ARRIVING),
              ...Array<Reply>(saving).fill(SAVING),
              SAVED,
            ],
            { steps: [{ pick: PHOTO }, "send"] }
          );
          for (const start of times as number[])
            most = Math.max(
              most,
              (times as number[]).filter((at) => at >= start && at <= start + 60).length
            );
        }
    assert.equal(most, 14);
    assert.ok(most < EXOMEM_RATE_LIMITS.uploadPagePass.limit);
  });

  it("counts a reply that never comes as lost", async () => {
    const page = await open([READY, "silent", "silent", SAVED], {
      steps: [{ pick: PHOTO }, "send"],
    });

    const sendEnd = TIMES.longest_send;
    assert.deepEqual(page.times, [0, 0, sendEnd + 2, sendEnd + 2 + TIMES.send_without_a_byte + 3]);
    assert.equal(page.out, USED.text);
  });

  it("offers a second send after one that kept nothing", async () => {
    for (const refused of [
      answer("not_saved", { again: true }),
      answer("busy"),
      answer("too_large"),
    ]) {
      const once = await open([READY, refused], { steps: [{ pick: PHOTO }, "send"] });
      assert.equal(once.out, refused.text);
      assert.ok(once.form);
      // Until the link is spent the tab keeps the token, for a phone that loads the page again.
      assert.equal(JSON.parse(once.store[KEY]).token, TOKEN);

      const twice = await open([READY, refused, SAVED], {
        steps: [{ pick: PHOTO }, "send", "send"],
      });
      assert.equal(twice.out, SAVED.text);
    }
  });

  it("takes no second send after an end, and keeps no token", async () => {
    for (const end of [
      answer("not_saved", { again: false }),
      answer("held"),
      answer("used"),
      ENDED,
      SAVED,
    ]) {
      const page = await open([READY, end], { steps: [{ pick: PHOTO }, "send"] });

      assert.equal(page.out, end.text);
      assert.equal(page.form, false);
      assert.deepEqual(page.store, {});
    }
  });

  it("copies the link for another browser, or shows it where there is no clipboard", async () => {
    const link = `${ORIGIN}/upload/send#${TOKEN}`;
    const page = await open([READY], { steps: ["copy"] });
    assert.deepEqual(page.copied, [link]);
    assert.ok(page.copy.startsWith(WORDS.copy) && page.link.hidden);

    const byHand = await open([READY], { steps: ["copy"], noClipboard: true });
    assert.equal(byHand.link.value, link);
    assert.ok(byHand.link.selected && !byHand.link.hidden);
  });

  it("hears the gateway's answer to a link that was copied wrongly", async () => {
    for (const fragment of ["%", "no%20token", "t\u00f6ken"]) {
      const page = await open([ENDED], { hash: `#${fragment}` });

      assert.equal(page.out, ENDED.text);
      assert.match(page.tokens[0], /^Bearer [!-~]+$/);
    }
  });

  it("shows an answer as text and judges it by its state", async () => {
    const page = await open([{ state: "saved", text: "<b>Saved.</b>", again: "no" }]);

    assert.equal(page.out, "<b>Saved.</b>");
    assert.equal(page.form, false);
  });
});

describe("the size limit of the upload page", () => {
  const tooLarge = (written: string) =>
    CONTRACT.states.too_large[0].text.replace("{limit}", written);
  const pick = (size: number): Step => ({ pick: { name: "film.mp4", size } });

  it("is the cell's, and a larger file is not sent", async () => {
    for (const [size, written] of Object.entries(CONTRACT.limit_text.examples)) {
      const ready = { ...READY, max_bytes: Number(size) };

      const page = await open([ready], { steps: [pick(Number(size) + 1), "send"] });
      assert.equal(page.out, tooLarge(written));
      assert.ok(page.form);
      assert.equal(page.asked.length, 1);

      const fits = await open([ready, SAVED], { steps: [pick(Number(size)), "send"] });
      assert.equal(fits.out, SAVED.text);
    }
  });

  it("is the one that the last answer gave", async () => {
    const page = await open([READY, { ...answer("too_large"), max_bytes: 2_000_000 }], {
      steps: [pick(3_000_000), "send", "send"],
    });

    assert.equal(page.out, tooLarge("2 MB"));
    assert.equal(page.asked.length, 2);
  });

  it("is forgotten with its link, and a late answer about that link does not set it", async () => {
    const small = { ...READY, max_bytes: 512 };
    const withoutLimit = { state: "ready", text: READY.text, again: true };

    const page = await open([small, { then: small, open: `#${TOKEN}` }, withoutLimit, SAVED], {
      steps: [{ open: `#${OTHER}` }, pick(513), "send"],
    });

    assert.equal(page.out, SAVED.text);
  });
});
