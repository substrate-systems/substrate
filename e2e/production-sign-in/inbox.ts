// The test inbox's read routes (infra/test-inbox-worker): the newest messages for one test
// address, and one message by id. Its bearer token is one of the proof's two secrets; the other
// is the site's sign-in proof secret (bot-check.ts).

export type InboxMessage = {
  id: string;
  from: string;
  subject: string;
  date: string | null;
  receivedAt: string;
};

const POLL_MS = 3_000;

export function inboxSettings() {
  const token = process.env.TEST_INBOX_TOKEN;
  if (!token) throw new Error("Set TEST_INBOX_TOKEN to the test inbox's bearer token.");
  return {
    token,
    url:
      process.env.TEST_INBOX_URL ?? "https://evermatter-test-inbox.substrate-systems.workers.dev",
    address: process.env.PRODUCTION_SIGN_IN_ADDRESS ?? "signin-test@evermatter.ai",
  };
}

async function listMessages(): Promise<InboxMessage[]> {
  const { token, url, address } = inboxSettings();
  const response = await fetch(`${url}/v1/inbox/${encodeURIComponent(address)}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`The test inbox answered ${response.status}.`);
  return ((await response.json()) as { messages: InboxMessage[] }).messages;
}

/** The first message that arrived at or after `since`, waiting up to `timeoutMs` for it. */
export async function waitForMessage(since: Date, timeoutMs = 120_000): Promise<InboxMessage> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fresh = (await listMessages()).filter((message) => new Date(message.receivedAt) >= since);
    // The list is newest first; the oldest fresh message answers this request.
    if (fresh.length > 0) return fresh[fresh.length - 1];
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`No email reached the test inbox within ${timeoutMs / 1000} s.`);
}
