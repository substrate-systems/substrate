// A test inbox for automated sign-in proofs. Email Routing hands this Worker the mail sent to
// the test addresses; it keeps each message's recipient, sender, subject, date and text body in
// KV for a day, and serves them back to a holder of the inbox token. It stores nothing else:
// no attachments, no HTML, and no mail for any other recipient.
//
// Shape from Cloudflare's email-routing-template (an `email` handler that rejects what it does
// not accept, and the routing rule declared in wrangler.jsonc); MIME parsing by postal-mime,
// the parser Cloudflare's Email Workers documentation uses.

import PostalMime from "postal-mime";

interface Env {
  INBOX: KVNamespace;
  /** Comma-separated base addresses this Worker accepts. */
  TEST_ADDRESSES: string;
  /** Bearer token for the read routes (a Worker secret). */
  INBOX_TOKEN?: string;
}

type Summary = { from: string; subject: string; date: string | null; receivedAt: string };
type Stored = Summary & { envelopeFrom: string; to: string; text: string };

const TTL_SECONDS = 24 * 60 * 60;
// Sign-in mail is a few kilobytes; anything far larger is not a message under test.
const MAX_RAW_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 100_000;
const MAX_FIELD_CHARS = 120;
// KV metadata holds at most 1024 bytes of JSON. These budgets, counted in encoded bytes, sum to
// 680, and the keys and the fixed-length receivedAt add under 100.
const METADATA_BYTES = { from: 200, subject: 400, date: 80 } as const;
const LIST_LIMIT = 20;
// Keys sort ascending; a key that counts down from this instant lists the newest message first.
const KEY_CLOCK_END = 10 ** 13;

function acceptedAddresses(env: Env): Set<string> {
  return new Set(
    env.TEST_ADDRESSES.split(",")
      .map((address) => address.trim().toLowerCase())
      .filter(Boolean)
  );
}

/** The recipient without a `+tag`, which Email Routing's subaddressing routes to the base rule. */
function baseAddress(address: string): string {
  const [local, domain] = address.toLowerCase().split("@");
  return `${local.split("+")[0]}@${domain}`;
}

function cut(value: string | undefined, max: number): string {
  return (value ?? "").slice(0, max);
}

const encoder = new TextEncoder();

/** The longest prefix whose JSON encoding fits `maxBytes`, cut between code points. */
function fitJson(value: string, maxBytes: number): string {
  const points = Array.from(value);
  let size = 0;
  let end = 0;
  for (const point of points) {
    // JSON.stringify of one code point, without its quotes: escapes count at their full length.
    const bytes = encoder.encode(JSON.stringify(point)).length - 2;
    if (size + bytes > maxBytes) break;
    size += bytes;
    end += 1;
  }
  return points.slice(0, end).join("");
}

async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const recipient = message.to.trim().toLowerCase();
  if (!acceptedAddresses(env).has(baseAddress(recipient))) {
    message.setReject("Unknown recipient");
    return;
  }
  if (message.rawSize > MAX_RAW_BYTES) {
    message.setReject("Message too large");
    return;
  }
  const parsed = await PostalMime.parse(message.raw, { attachmentEncoding: "arraybuffer" });
  const receivedAt = new Date();
  const summary: Summary = {
    // The From header's address names the site's sender; the envelope sender is the mail
    // provider's bounce address, kept with the message only (not in the size-capped metadata).
    // The From header can be forged: this Worker reads no authentication verdict, so forged mail
    // that claims the site's sender reaches the proof, which then fails (see README).
    from: fitJson(parsed.from?.address ?? "", METADATA_BYTES.from),
    subject: fitJson(parsed.subject ?? "", METADATA_BYTES.subject),
    date: parsed.date ? fitJson(parsed.date, METADATA_BYTES.date) : null,
    receivedAt: receivedAt.toISOString(),
  };
  const stored: Stored = {
    ...summary,
    envelopeFrom: cut(message.from, MAX_FIELD_CHARS),
    to: recipient,
    text: cut(parsed.text, MAX_TEXT_CHARS),
  };
  const order = String(KEY_CLOCK_END - receivedAt.getTime()).padStart(13, "0");
  await env.INBOX.put(`${recipient}/${order}-${crypto.randomUUID()}`, JSON.stringify(stored), {
    expirationTtl: TTL_SECONDS,
    metadata: summary,
  });
}

async function digest(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

/** Compares digests, so the comparison takes the same time whatever the presented token's length. */
async function authorized(request: Request, env: Env): Promise<boolean> {
  const expected = env.INBOX_TOKEN;
  if (!expected) return false;
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const [a, b] = await Promise.all([digest(presented), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
  if (!(await authorized(request, env))) return json({ error: "unauthorized" }, 401);
  const url = new URL(request.url);
  // GET /v1/inbox/<address>            the newest messages for one recipient
  // GET /v1/inbox/<address>/<id>       one message
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return json({ error: "not_found" }, 404);
  }
  if (request.method !== "GET" || parts.length < 3 || parts[0] !== "v1" || parts[1] !== "inbox") {
    return json({ error: "not_found" }, 404);
  }
  const address = parts[2].toLowerCase();
  if (!acceptedAddresses(env).has(baseAddress(address))) return json({ error: "not_found" }, 404);
  if (parts.length === 3) {
    const listed = await env.INBOX.list<Summary>({ prefix: `${address}/`, limit: LIST_LIMIT });
    return json({
      messages: listed.keys.map((key) => ({
        id: key.name.slice(address.length + 1),
        ...key.metadata,
      })),
    });
  }
  if (parts.length === 4) {
    const stored = await env.INBOX.get(`${address}/${parts[3]}`);
    return stored
      ? json({ id: parts[3], ...JSON.parse(stored) })
      : json({ error: "not_found" }, 404);
  }
  return json({ error: "not_found" }, 404);
}

export default {
  fetch: handleFetch,
  email: handleEmail,
} satisfies ExportedHandler<Env>;
