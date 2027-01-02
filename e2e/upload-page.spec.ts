/**
 * The gateway's upload page in a real browser at phone width: its security policy admits its own
 * script, a tap opens the phone's file picker, and a person sees what became of the file. A small
 * server stands in for the gateway's two other routes and gives the answers that each test names.
 * It needs nothing from the web app that the suite starts.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { devices, expect, test, type Page } from "@playwright/test";
import contract from "../contracts/upload-page-v1.json";
import {
  UPLOAD_PAGE,
  UPLOAD_PAGE_HEADERS,
  UPLOAD_PAGE_PATH,
} from "../src/exomem-gateway/cloud-upload-page";

const { token, routes, page_sentences: words, states, reasons } = contract;
const FIRST = `${token.prefix}ab12.${"0a".repeat(32)}`;
const SECOND = `${token.prefix}ab12.${"1b".repeat(32)}`;
const PHOTO = { name: "photo.jpg", mimeType: "image/jpeg", buffer: Buffer.from("a photo") };
const LIMIT = 50_000;

const ready = {
  state: "ready",
  text: states.ready[0].text.replace("{limit}", "50 KB"),
  again: true,
  max_bytes: LIMIT,
};
const saved = { state: "saved", text: states.saved[0].text, again: false };
const arriving = { state: "arriving", text: states.arriving[0].text, again: false };
const used = states.used[0].text;
const ended = { state: "ended", text: states.ended[0].text, again: false };
const brokenOff = {
  state: "not_saved",
  text: states.not_saved[0].text.replace("{reason}", reasons.send_broken_off),
  again: true,
  max_bytes: LIMIT,
};

/** One answer, or "cut": the connection breaks without one. */
type Reply = { status: number; body: object } | "cut" | Promise<{ status: number; body: object }>;

test.use({ ...devices["Pixel 7"], viewport: { width: 390, height: 844 } });

class StandIn {
  readonly sends: { authorization?: string; body: string }[] = [];
  readonly reads: (string | undefined)[] = [];
  private constructor(
    private readonly server: Server,
    readonly origin: string
  ) {}

  /** The last answer of each list repeats. */
  static async start(answers: { reads: Reply[]; sends?: Reply[] }): Promise<StandIn> {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const standIn = new StandIn(server, `http://127.0.0.1:${port}`);
    const left = { reads: [...answers.reads], sends: [...(answers.sends ?? [])] };
    const next = (list: Reply[]) => (list.length > 1 ? list.shift() : list[0]);
    const reply = async (
      later: Reply | undefined,
      request: IncomingMessage,
      out: ServerResponse
    ) => {
      const answer = await later;
      if (answer === undefined || answer === "cut") request.socket.destroy();
      else
        out
          .writeHead(answer.status, { "content-type": "application/json" })
          .end(JSON.stringify(answer.body));
    };
    server.on("request", async (request: IncomingMessage, out: ServerResponse) => {
      // A browser asks again by itself when a used connection breaks; here each request has its own.
      out.setHeader("connection", "close");
      const route = `${request.method} ${request.url}`;
      const { authorization } = request.headers;
      if (route === `GET ${UPLOAD_PAGE_PATH}`) {
        out.writeHead(200, UPLOAD_PAGE_HEADERS).end(UPLOAD_PAGE);
      } else if (route === `GET ${routes.status.path}`) {
        standIn.reads.push(authorization);
        await reply(next(left.reads), request, out);
      } else if (route === `POST ${routes.send.path}`) {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(part as Buffer);
        standIn.sends.push({ authorization, body: Buffer.concat(parts).toString("latin1") });
        await reply(next(left.sends), request, out);
      } else out.writeHead(404).end();
    });
    return standIn;
  }

  link(value: string): string {
    return `${this.origin}${UPLOAD_PAGE_PATH}#${value}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((done) => this.server.close(done));
  }
}

let standIn: StandIn | undefined;
test.afterEach(async () => {
  await standIn?.stop();
  standIn = undefined;
});

const says = (page: Page, text: string) => expect(page.getByRole("status")).toHaveText(text);
const sendButton = (page: Page) => page.getByRole("button", { name: words.send, exact: true });

async function pick(page: Page, file: typeof PHOTO): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await page.getByText(words.pick, { exact: true }).tap();
  await (await chooser).setFiles(file);
  await expect(page.getByText(file.name, { exact: true })).toBeVisible();
}

test("sends the picked file and says that it was saved", async ({ page }) => {
  standIn = await StandIn.start({
    reads: [{ status: 200, body: ready }],
    sends: [{ status: 201, body: saved }],
  });

  await page.goto(standIn.link(FIRST));
  await says(page, ready.text);
  await expect(page.getByText(words.whose, { exact: true })).toBeVisible();
  await expect(page.getByText(words.sensitive, { exact: true })).toBeVisible();
  await expect(sendButton(page)).toBeDisabled();
  // The address bar keeps no token, and a phone shows the page without sideways scrolling.
  expect(page.url()).toBe(`${standIn.origin}${UPLOAD_PAGE_PATH}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  );
  // The security policy admits the page's own style, as it admits the script that wrote the text.
  await expect(page.locator("body")).toHaveCSS("max-width", "480px");
  await pick(page, PHOTO);
  await sendButton(page).tap();

  await says(page, saved.text);
  await expect(sendButton(page)).toBeHidden();
  expect(standIn.sends).toHaveLength(1);
  const [{ authorization, body }] = standIn.sends;
  expect(authorization).toBe(`Bearer ${FIRST}`);
  expect(body.indexOf('name="filename"')).toBeGreaterThan(-1);
  expect(body.indexOf('name="file"; filename="photo.jpg"')).toBeGreaterThan(
    body.indexOf('name="filename"')
  );
  expect(body).toContain("a photo");
});

test("offers a second send after one that was cut", async ({ page }) => {
  standIn = await StandIn.start({
    reads: [
      { status: 200, body: ready },
      { status: 200, body: brokenOff },
    ],
    sends: ["cut", { status: 201, body: saved }],
  });
  await page.goto(standIn.link(FIRST));
  await pick(page, PHOTO);
  await sendButton(page).tap();

  await says(page, states.unknown[0].text);
  await says(page, brokenOff.text);
  await sendButton(page).tap();

  await says(page, saved.text);
  // The page alone decides on a second send; the browser repeats none by itself.
  expect(standIn.sends).toHaveLength(2);
});

/** An answer that waits until the test gives it. */
function held() {
  let give = (_answer: { status: number; body: object }): void => undefined;
  const answer = new Promise<{ status: number; body: object }>((done) => (give = done));
  return { answer, give: (body: object, status: number) => give({ status, body }) };
}

/** Two tabs of one link: the first one's send runs when the second one sends. */
async function sendFromTwoTabs(page: Page, reads: Reply[], sends: Reply[]) {
  const running = held();
  standIn = await StandIn.start({
    reads: [{ status: 200, body: ready }, { status: 200, body: ready }, ...reads],
    sends: [running.answer, { status: 200, body: arriving }, ...sends],
  });
  const second = await page.context().newPage();
  for (const [tab, name] of [
    [page, "first.jpg"],
    [second, "second.jpg"],
  ] as const) {
    await tab.goto(standIn.link(FIRST));
    await pick(tab, { ...PHOTO, name });
  }
  await sendButton(page).tap();
  await says(page, words.sending);
  await expect.poll(() => standIn?.sends.length).toBe(1);
  await sendButton(second).tap();
  await says(second, states.unknown[0].text);
  return { second, running };
}

test("never calls the file of another tab saved as its own", async ({ page }) => {
  const { second, running } = await sendFromTwoTabs(page, [{ status: 200, body: saved }], []);
  const shown: string[] = [];
  await second.exposeFunction("noted", (text: string) => shown.push(text));
  await second.evaluate(() => {
    const out = document.getElementById("out") as HTMLElement;
    const { noted } = window as unknown as { noted: (text: string) => void };
    new MutationObserver(() => noted(out.textContent ?? "")).observe(out, { childList: true });
  });

  running.give(saved, 201);

  await says(page, saved.text);
  await says(second, used);
  await expect(sendButton(second)).toBeHidden();
  expect(shown).not.toContain(saved.text);
});

test("offers the send again when the other tab's file was not saved", async ({ page }) => {
  const { second, running } = await sendFromTwoTabs(
    page,
    [{ status: 200, body: brokenOff }],
    [{ status: 201, body: saved }]
  );
  running.give(brokenOff, 400);

  await says(second, brokenOff.text);
  await sendButton(second).tap();

  await says(second, saved.text);
  expect(standIn?.sends.at(-1)?.body).toContain("second.jpg");
});

test("does not guess whose file was saved after a reload during its send", async ({ page }) => {
  standIn = await StandIn.start({
    reads: [
      { status: 200, body: ready },
      { status: 200, body: arriving },
      { status: 200, body: saved },
    ],
    sends: [held().answer],
  });
  await page.goto(standIn.link(FIRST));
  await pick(page, PHOTO);
  await sendButton(page).tap();
  await expect.poll(() => standIn?.sends.length).toBe(1);

  await page.reload();

  await says(page, states.unknown[0].text);
  await says(page, used);
  await expect(sendButton(page)).toBeHidden();
});

test("says that an ended link has ended and takes no file", async ({ page }) => {
  standIn = await StandIn.start({ reads: [{ status: 410, body: ended }] });

  await page.goto(standIn.link(FIRST));

  await says(page, ended.text);
  await expect(sendButton(page)).toBeHidden();
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
});

test("forgets the file of the first link when a second one opens in the tab", async ({ page }) => {
  standIn = await StandIn.start({
    reads: [{ status: 200, body: ready }],
    sends: [{ status: 201, body: saved }],
  });
  await page.goto(standIn.link(FIRST));
  await pick(page, PHOTO);

  await page.evaluate((value) => {
    location.hash = value;
  }, SECOND);

  await expect(page.getByText(PHOTO.name, { exact: true })).toBeHidden();
  await says(page, ready.text);
  await expect(sendButton(page)).toBeDisabled();
  await pick(page, { ...PHOTO, name: "second.jpg" });
  await sendButton(page).tap();
  await says(page, saved.text);
  expect(standIn.reads).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
  expect(standIn.sends.map(({ authorization }) => authorization)).toEqual([`Bearer ${SECOND}`]);
  expect(standIn.sends[0].body).toContain("second.jpg");
});

test("waits for a server that does not answer, and then shows the form", async ({ page }) => {
  standIn = await StandIn.start({ reads: ["cut", { status: 200, body: ready }] });

  await page.goto(standIn.link(FIRST));

  await says(page, words.unknown_before_send);
  await expect(sendButton(page)).toBeHidden();
  await says(page, ready.text);
  await expect(sendButton(page)).toBeVisible();
});

test("refuses a file above the limit without a send", async ({ page }) => {
  standIn = await StandIn.start({ reads: [{ status: 200, body: ready }] });
  await page.goto(standIn.link(FIRST));

  await pick(page, { ...PHOTO, name: "film.mp4", buffer: Buffer.alloc(LIMIT + 1) });
  await sendButton(page).tap();

  await says(page, states.too_large[0].text.replace("{limit}", "50 KB"));
  await expect(sendButton(page)).toBeVisible();
  expect(standIn.sends).toEqual([]);
});
