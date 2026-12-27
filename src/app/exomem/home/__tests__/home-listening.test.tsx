import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { home, NONE } from "./home-fixture";

const PATH = "/api/evermatter/cloud/home/source-connection";
const TOKEN = "invented-token-0f7c";
const DISCONNECTED = { state: "not_connected" };

function connected(account = "invented-listener", more: Record<string, unknown> = {}) {
  return {
    state: "connected",
    account,
    expiresAt: "2028-01-05T10:00:00.000Z",
    expiresSoon: false,
    offered: true,
    ...more,
  };
}
const made = (fetch: "started" | "waits" | "not_started" | "off") => ({
  state: "connected",
  connection: connected(),
  fetch,
});

type Answer = { status?: number; body: unknown } | "lost";

/** Home with a stand-in for the connection's route: `reads` and `answers` are used in order. */
async function listening(reads: Answer[], answers: Answer[] = []) {
  const posts: Record<string, unknown>[] = [];
  const next = (queue: Answer[], last: Answer): Promise<Response> => {
    const answer = queue.length > 1 ? queue.shift()! : (queue[0] ?? last);
    return answer === "lost"
      ? Promise.reject(new Error("offline"))
      : Promise.resolve(Response.json(answer.body, { status: answer.status ?? 200 }));
  };
  const page = await home(NONE, undefined, undefined, undefined, {
    channelOn: true,
    intercept(path, init) {
      if (path !== PATH) return;
      if (init?.method !== "POST") return next(reads, { body: DISCONNECTED });
      posts.push(JSON.parse(String(init.body)));
      return next(answers, "lost");
    },
  });
  const shows = (text: string) => page.until(() => page.text().includes(text), `"${text}"`);
  const openDialog = () =>
    page.dom.window.document.querySelector("dialog[open]")?.querySelector("h2")?.textContent ??
    null;
  const enter = async (token = TOKEN) => {
    await page.click("Connect…");
    await page.type("User token", token);
    await page.submit("Connect");
  };
  const field = () =>
    page.dom.window.document.querySelector<HTMLInputElement>('input[type="password"]')!;
  return { ...page, posts, shows, openDialog, enter, field };
}

describe("Home's listening history", () => {
  it("stays hidden while the server does not offer it", async () => {
    const page = await listening([{ status: 404, body: {} }]);
    await page.until(() => page.requests.includes(PATH), "the read");
    assert.ok(!page.text().includes("Listening history"));
  });

  it("connects with the token alone, and says how far back the first fetch goes", async () => {
    const page = await listening([{ body: DISCONNECTED }], [{ body: made("started") }]);
    await page.shows("Listening history");
    await page.click("Connect…");
    assert.equal(page.openDialog(), "Connect ListenBrainz");
    assert.match(page.text(), /first fetch saves only your newest plays/);
    assert.match(page.text(), /For older plays, add your ListenBrainz export/);
    assert.equal(page.field().autocomplete, "off");
    await page.type("User token", TOKEN);
    await page.submit("Connect");
    await page.shows("connected as invented-listener");
    await page.shows("Your newest plays are on their way");
    assert.deepEqual(page.posts, [{ action: "connect", token: TOKEN }]);
    assert.equal(page.openDialog(), null);
    assert.equal(page.field().value, "", "the page forgets the token");
    assert.ok(!page.requests.some((path) => path.includes(TOKEN)));
    assert.ok(page.button("Start again"));
  });

  it("says that the token was refused at the field, which is announced as wrong", async () => {
    const page = await listening([{ body: DISCONNECTED }], [{ body: { state: "token_refused" } }]);
    await page.shows("Listening history");
    await page.enter();
    await page.shows("ListenBrainz did not accept this token");
    const field = page.field();
    assert.equal(field.getAttribute("aria-invalid"), "true");
    const described = field
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => page.dom.window.document.getElementById(id)?.textContent)
      .join(" ");
    assert.match(described, /did not accept this token/);
    assert.equal(page.openDialog(), "Connect ListenBrainz");
  });

  it("keeps the form open and blames ListenBrainz, not the token, when it gave no answer", async () => {
    const page = await listening([{ body: DISCONNECTED }], [{ body: { state: "no_answer" } }]);
    await page.shows("Listening history");
    await page.enter();
    await page.shows("ListenBrainz did not answer, so nothing was connected");
    assert.ok(!page.text().includes("did not accept this token"));
    assert.equal(page.openDialog(), "Connect ListenBrainz");
  });

  const BLOCKED: [state: string, says: string[], support: boolean][] = [
    ["after_move", ["is not ready for your memory yet", "Your token is fine"], false],
    ["title_taken", ["You already have a list named Music Plays", "Rename your list"], false],
    ["title_twice", ["More than one of your lists", "rename the others"], false],
    ["other_account", ["already follows another ListenBrainz account"], true],
    ["not_available", ["is not available for your account yet"], false],
    ["refused", ["could not set up your listening history"], true],
  ];
  for (const [state, says, support] of BLOCKED) {
    for (const from of ["connect", "start"]) {
      it(`says what is in the way, and promises no retry, after ${state} on ${from}`, async () => {
        const page = await listening(
          [{ body: from === "connect" ? DISCONNECTED : connected() }],
          [{ body: { state } }]
        );
        await page.shows("Listening history");
        if (from === "connect") await page.enter();
        else await page.click("Start again");
        for (const text of says) await page.shows(text);
        assert.match(page.text(), /nothing is connected/i);
        assert.doesNotMatch(page.text(), /in a minute|Start again|connected as|did not accept/);
        assert.ok(page.button("Connect…"));
        const link = [...page.dom.window.document.querySelectorAll("a")].find(
          (element) => element.textContent === "write to support"
        );
        assert.equal(Boolean(link), support);
        if (support) assert.match(link!.getAttribute("href")!, /\/support$/);
      });
    }
  }

  it("says that fetching is paused, and that the person is still connected", async () => {
    const page = await listening([{ body: connected() }], [{ body: made("off") }]);
    await page.shows("Listening history");
    await page.click("Start again");
    await page.shows("has paused fetching from ListenBrainz");
    await page.shows("connected as invented-listener");
    assert.doesNotMatch(page.text(), /nothing is connected|in a minute/i);
  });

  it("asks about a new account name, and sends the question back only on a yes", async () => {
    const question = {
      state: "question",
      account: "second-name",
      previousAccount: "first-name",
      question: "q1",
    };
    const page = await listening(
      [{ body: DISCONNECTED }],
      [{ body: question }, { body: question }, { body: made("started") }]
    );
    await page.shows("Listening history");
    await page.enter();
    await page.shows("This vault followed first-name on ListenBrainz");
    assert.equal(page.openDialog(), "Is this a new name?");
    await page.click("No, keep it as it is");
    await page.shows("Nothing changed. This vault followed first-name");
    await page.shows("To use a second account, write to support.");
    assert.equal(page.posts.length, 1, "a no sends nothing");

    await page.enter();
    await page.until(() => page.openDialog() === "Is this a new name?", "the question again");
    await page.click("Yes, same listener");
    await page.shows("connected as invented-listener");
    assert.deepEqual(page.posts.at(-1), { action: "connect", token: TOKEN, confirm: "q1" });
  });

  it("says that the fetch has not started, and starts it again", async () => {
    const page = await listening(
      [{ body: DISCONNECTED }],
      [{ body: made("not_started") }, { body: made("started") }]
    );
    await page.shows("Listening history");
    await page.enter();
    await page.shows("the first fetch has not started");
    await page.click("Start again");
    await page.shows("Started. New plays are on their way.");
    assert.deepEqual(page.posts.at(-1), { action: "start" });
  });

  it("keeps the connection, and says that the fetch waits, while the memory does not run", async () => {
    const page = await listening(
      [{ body: DISCONNECTED }],
      [{ body: made("waits") }, { body: made("waits") }]
    );
    await page.shows("Listening history");
    await page.enter();
    await page.shows("so the first fetch waits");
    await page.shows("connected as invented-listener");
    await page.click("Start again");
    await page.shows("so the fetch waits");
    assert.doesNotMatch(page.text(), /in a minute/);
  });

  it("says follows, not followed, while the earlier account is still connected", async () => {
    const page = await listening(
      [{ body: connected("first-name", { expiresSoon: true }) }],
      [
        {
          body: {
            state: "question",
            account: "second-name",
            previousAccount: "first-name",
            question: "q1",
          },
        },
      ]
    );
    await page.click("Connect again…");
    await page.type("User token", TOKEN);
    await page.submit("Connect");
    await page.click("No, keep it as it is");
    await page.shows("Nothing changed. This vault follows first-name");
  });

  it("sends one request when the form is sent twice before the page has drawn again", async () => {
    const page = await listening([{ body: DISCONNECTED }], [{ body: made("started") }]);
    await page.shows("Listening history");
    await page.click("Connect…");
    await page.type("User token", TOKEN);
    const form = page.button("Connect")!.closest("form")!;
    await act(async () => {
      for (let sent = 0; sent < 2; sent += 1) {
        form.dispatchEvent(
          new page.dom.window.Event("submit", { bubbles: true, cancelable: true })
        );
      }
    });
    await page.shows("connected as invented-listener");
    assert.equal(page.posts.length, 1);
  });

  it("shows nothing after a failed read to a person who had no row before it", async () => {
    const page = await listening([{ status: 500, body: {} }]);
    await page.until(() => page.requests.includes(PATH), "the read");
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.ok(!page.text().includes("Listening history"));
    assert.ok(!page.text().includes("ListenBrainz"));
  });

  it("never shows a failed read as not connected", async () => {
    const page = await listening(
      [{ body: DISCONNECTED }, { status: 500, body: {} }, { body: connected() }],
      ["lost"]
    );
    await page.shows("Listening history");
    await page.enter();
    await page.shows("We can’t check your ListenBrainz connection right now");
    assert.equal(page.button("Connect…"), undefined);
    await page.click("Try again");
    await page.shows("connected as invented-listener");
  });

  it("shows a connection that was made although its answer was lost", async () => {
    const page = await listening([{ body: DISCONNECTED }, { body: connected() }], ["lost"]);
    await page.shows("Listening history");
    await page.enter();
    await page.shows("connected as invented-listener");
    assert.equal(page.openDialog(), null);
  });

  it("disconnects only after it said what stays and when the fetches stop", async () => {
    const page = await listening(
      [{ body: connected() }, { body: DISCONNECTED }],
      [{ body: DISCONNECTED }]
    );
    await page.shows("connected as invented-listener");
    await page.click("Disconnect…");
    assert.equal(page.openDialog(), "Disconnect ListenBrainz?");
    assert.match(page.text(), /saved plays stay in your vault/);
    assert.match(page.text(), /within five minutes/);
    assert.match(page.text(), /fetched before then are still saved/);
    assert.equal(page.posts.length, 0);
    await page.click("Disconnect");
    await page.shows("Disconnected.");
    assert.deepEqual(page.posts, [{ action: "disconnect" }]);
    assert.ok(page.button("Connect…"));
  });

  it("offers to connect again before the connection runs out", async () => {
    const soon = await listening([{ body: connected("invented-listener", { expiresSoon: true }) }]);
    await soon.shows("Runs out 5 January 2028");
    assert.ok(soon.button("Connect again…"));
  });

  it("asks to connect again when the connection has run out", async () => {
    const page = await listening([{ body: { state: "expired", account: "invented-listener" } }]);
    await page.shows("has run out. Connect again to go on.");
    assert.ok(page.button("Connect again…"));
  });

  it("leaves only Disconnect when the account is no longer offered a connection", async () => {
    const page = await listening([{ body: connected("invented-listener", { offered: false }) }]);
    await page.shows("connected as invented-listener");
    assert.equal(page.button("Start again"), undefined);
    assert.ok(page.button("Disconnect…"));
  });
});
