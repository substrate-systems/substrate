/**
 * The page that lets a person send one file by a link (take-a-file-by-link D6). It is the personal
 * server's page with the same style and headers, built from the same contract. Its script differs in
 * two things: it takes the size limit from the cell's answers, because one page serves every cell, and
 * after a send only the answer to that send can make it say that the file arrived.
 *
 * The page is the same bytes for every link. The token stays in the address after `#`, which no
 * request carries, and travels only in the authorization header of a send and of a status read.
 * Every sentence that it shows is the contract's or an answer's; the script writes none of its own.
 */
import { createHash } from "node:crypto";
import contract from "../../contracts/upload-page-v1.json";

// Raw, so an escape reaches the browser as written. `PAGE` comes before it.
const SCRIPT = String.raw`
const KEY = "evermatter-upload-page";
const WAITING = ["arriving", "saving", "unknown"];
const ARRIVED = ["saved", "held"];
const NOTHING = {...PAGE.unknown, away: true};
const get = (id) => document.getElementById(id);
const form = get("form"), file = get("file"), picked = get("picked"), send = get("send"), copy = get("copy");
const link = get("link"), out = get("out");

// The token and whether this tab has sent a file, so a phone that unloads the page while its camera is open goes on.
// A browser without storage works until the page is loaded again.
let token = "", sent = false, turn = 0;
// The size that this link's cell takes, once an answer has named it.
let limit = Infinity;
try { ({token = "", sent = false} = JSON.parse(sessionStorage.getItem(KEY)) || {}); } catch {}
const keep = () => { try { sessionStorage.setItem(KEY, JSON.stringify({token, sent})); } catch {} };
const forget = () => { token = ""; try { sessionStorage.removeItem(KEY); } catch {} };

// The contract's limit_text; the page cannot ask the gateway for it, since every link gets the same page.
const limitText = (bytes) => {
  if (bytes >= 1e6) return Math.floor(bytes / 1e6).toLocaleString("en") + " MB";
  return bytes >= 1e3 ? Math.floor(bytes / 1e3) + " KB" : bytes + " bytes";
};

const show = (text, again = false) => { out.textContent = text; form.hidden = !again; };
const wait = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));

// One request with the token. No answer, or one that is not the page's own, says nothing about the file, and neither does
// an 'unknown' that comes with a server's fault: 'away' tells these apart from an 'unknown' about a file that was sent.
const ask = async (path, seconds, request = {}) => {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), seconds * 1000);
  try {
    const headers = {Authorization: "Bearer " + token.replace(/[^!-~]/g, "?")};
    const reply = await fetch(path, {...request, headers, signal: stop.signal});
    const answer = await reply.json();
    if (typeof answer.state !== "string" || typeof answer.text !== "string") return NOTHING;
    return {...answer, away: answer.state === "unknown" && reply.status >= 500};
  } catch {
    return NOTHING;
  } finally {
    clearTimeout(timer);
  }
};
const read = () => ask("send/status", PAGE.silent);

// Shows an answer, and reads again while it may still change: soon at first, then rarely while the file arrives. Before
// any send it waits for a server without an end, since there is no file to speak of. 'own' is true for the answer to
// this page's own send. A read speaks only of the link, and the file that came by it may be another tab's: a send that
// met another one left no file. So once this tab has sent, only a final answer to its own send says that the file arrived.
const follow = async (answer, mine, own = false) => {
  let total = 0, since = 0, before = "", idle = false;
  while (mine === turn) {
    if (Number.isInteger(answer.max_bytes) && answer.max_bytes > 0) limit = answer.max_bytes;
    if (!WAITING.includes(answer.state)) {
      if (sent && !own && ARRIVED.includes(answer.state)) answer = PAGE.used;
      if (answer.again !== true) forget();
      return show(answer.text, answer.again === true);
    }
    const left = idle;
    idle = answer.away === true && !sent;
    if (left && !idle) total = since = 0;
    // The last byte starts the save, which gets the short waits for itself.
    if (before === "arriving" && answer.state !== "arriving") since = 0;
    before = answer.state;
    const rarely = idle ? PAGE.idle : before === "arriving" ? PAGE.arriving : Infinity;
    const next = PAGE.again.find((at) => at > since) ?? since + rarely;
    if (!idle && total + next - since > PAGE.longest) return show(PAGE.words.give_up);
    show(idle ? PAGE.words.unknown_before_send : sent ? NOTHING.text : answer.text);
    await wait(next - since);
    total += next - since;
    since = next;
    if (mine === turn) answer = await read();
    own = false;
  }
};

const begin = async () => {
  let given = location.hash.slice(1);
  try { given = decodeURIComponent(given); } catch {}
  if (given) {
    history.replaceState(null, "", location.pathname);
    if (given !== token) {
      // Another link begins again: the file that was chosen for the earlier one must not go with this one.
      token = given;
      sent = false;
      limit = Infinity;
      file.value = "";
      file.onchange();
      copy.textContent = PAGE.words.copy;
    }
    keep();
  }
  const mine = ++turn;
  link.hidden = true;
  if (!token) return show(PAGE.words.no_token);
  show("");
  const answer = await read();
  await follow(answer, mine);
};

file.onchange = () => { picked.textContent = file.files[0] ? file.files[0].name : ""; send.disabled = !file.files[0]; };

copy.onclick = async () => {
  link.value = location.origin + location.pathname + "#" + token;
  try {
    await navigator.clipboard.writeText(link.value);
    copy.textContent = PAGE.words.copy + " \u2713";
  } catch {
    // No clipboard here: the person copies it by hand.
    link.hidden = false;
    link.select();
  }
};

form.onsubmit = async (event) => {
  event.preventDefault();
  const chosen = file.files[0];
  if (!chosen) return;
  if (chosen.size > limit) return show(PAGE.too_large.replace("{limit}", limitText(limit)), true);
  const mine = ++turn;
  const body = new FormData();
  body.append("filename", chosen.name);
  body.append("file", chosen, chosen.name);
  sent = true;
  keep();
  show(PAGE.words.sending);
  const answer = await ask("../upload", PAGE.longest, {method: "POST", body});
  await follow(answer, mine, true);
};

addEventListener("hashchange", begin);
file.onchange();
begin();
`;

const STYLE = `
:root{color-scheme:light dark}
body{font:1rem/1.5 system-ui,sans-serif;max-width:30rem;margin:0 auto;padding:1.5rem 1rem}
h1{font-size:1.25rem;margin:0 0 1rem}
p{margin:0 0 1rem;overflow-wrap:anywhere}
input,button,.pick{box-sizing:border-box;font:inherit;width:100%;min-height:3rem;padding:.6rem 1rem;border-radius:.5rem}
.pick{display:block;text-align:center;cursor:pointer;border:1px solid}
button{border:1px solid;background:none;color:inherit;cursor:pointer}
#send{background:CanvasText;color:Canvas;border-color:CanvasText;margin-bottom:2rem}
#send:disabled{opacity:.45;cursor:default}
#file{position:absolute;width:1px;min-height:1px;height:1px;padding:0;opacity:0}
#file:focus-visible+.pick,button:focus-visible{outline:3px solid Highlight;outline-offset:2px}
#picked{min-height:1.5rem;margin:.5rem 0 1rem}
#link{margin-top:.5rem;border:1px solid}
[hidden]{display:none!important}
`;

const { page_sentences: words, states, times_seconds: times } = contract;

const [unknown] = states.unknown;
const [used] = states.used;
const PAGE = {
  words,
  unknown: { state: "unknown", text: unknown.text, again: unknown.again },
  used: { state: "used", text: used.text, again: used.again },
  too_large: states.too_large[0].text,
  again: times.read_again,
  arriving: times.read_again_while_arriving,
  idle: times.read_again_without_an_answer,
  longest: times.longest_send,
  silent: times.send_without_a_byte,
};

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

/** The content-security-policy source that admits exactly this inline text. */
function source(text: string): string {
  return `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
}

// No `<` can end the script element early, whatever a sentence of the contract says one day.
const script = `\nconst PAGE = ${JSON.stringify(PAGE).replaceAll("<", "\\u003c")};${SCRIPT}`;

export const UPLOAD_PAGE_PATH = contract.routes.page.path;

export const UPLOAD_PAGE = Buffer.from(`<!doctype html>
<html lang=en>
<meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>Evermatter</title>
<style>${STYLE}</style>
<h1>Evermatter</h1>
<p id=out role=status></p>
<form id=form hidden>
<p>${escapeHtml(words.whose)}</p>
<p>${escapeHtml(words.sensitive)}</p>
<input id=file type=file><label class=pick for=file>${escapeHtml(words.pick)}</label>
<p id=picked></p>
<button id=send type=submit>${escapeHtml(words.send)}</button>
<p>${escapeHtml(words.no_picker)}</p>
<button id=copy type=button>${escapeHtml(words.copy)}</button>
<input id=link readonly hidden aria-label="${escapeHtml(words.copy)}">
</form>
<script>${script}</script>
</html>`);

// The page runs only its own script and talks only to this gateway; nothing caches it, passes its
// address on, or keeps a hold on its window from the page that opened it.
export const UPLOAD_PAGE_HEADERS = {
  ...contract.page_headers,
  "Content-Type": "text/html; charset=utf-8",
  "Content-Length": String(UPLOAD_PAGE.length),
  "Content-Security-Policy":
    `default-src 'none'; script-src ${source(script)}; style-src ${source(STYLE)}; ` +
    "connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
};
