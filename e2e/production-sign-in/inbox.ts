// The test inbox's read routes (infra/test-inbox-worker): the newest messages for one test
// address, and one message by id. Its bearer token is one of the proof's two secrets; the other
// is the site's sign-in proof secret (bot-check.ts).

import { signInCodeSubject } from "../../src/lib/email-templates/exomem-access";
import { NEW_BROWSER_SUBJECT } from "../../src/lib/email-templates/exomem-new-browser";
import { EXOMEM_SENDER } from "../../src/lib/exomem-hosted/mail-sender";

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
    sender: (process.env.PRODUCTION_SIGN_IN_SENDER ?? EXOMEM_SENDER.senderEmail).toLowerCase(),
  };
}

async function listMessages(): Promise<InboxMessage[]> {
  const { token, url, address } = inboxSettings();
  const response = await fetch(`${url}/v1/inbox/${encodeURIComponent(address)}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`The test inbox answered ${response.status}.`);
  try {
    return ((await response.json()) as { messages: InboxMessage[] }).messages;
  } catch {
    // A parse error can quote the answer, which holds received mail.
    throw new Error("The test inbox's answer could not be read.");
  }
}

/** Keeps a code out of the public log of a GitHub run. Only six digits ever reach the command. */
export function maskCode(code: string): void {
  if (process.env.GITHUB_ACTIONS !== "true" || !/^\d{6}$/.test(code)) return;
  // The runner reads a command only at the start of a line.
  process.stdout.write(`\n::add-mask::${code}\n`);
}

/**
 * The code in the first email that the site's sender sent at or after `since`, waiting up to
 * `timeoutMs`. Mail from any other sender is ignored, and so is the email about an earlier sign-in
 * from a new browser. Any other site email without a code fails at once. Anybody can send mail to the
 * address, so no error names what a message says: a subject can carry a command for GitHub's log.
 */
export async function waitForCode(since: Date, timeoutMs = 120_000): Promise<string> {
  const { sender } = inboxSettings();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fresh = (await listMessages()).filter(
      (message) =>
        message.from.toLowerCase() === sender &&
        message.subject !== NEW_BROWSER_SUBJECT &&
        new Date(message.receivedAt) >= since
    );
    // The list is newest first; the oldest fresh message answers this request.
    const message = fresh.at(-1);
    if (message) {
      const code = message.subject.split(" ")[0];
      if (/^\d{6}$/.test(code) && message.subject === signInCodeSubject(code)) {
        maskCode(code);
        return code;
      }
      throw new Error(
        "The test address got an email without a code. Read its subject in the test inbox: the " +
          "address may own no Evermatter account, or the email may be a reminder or a forgery."
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`No email from ${sender} reached the test inbox within ${timeoutMs / 1000} s.`);
}

/** When each email about a sign-in from a new browser came. The inbox keeps an email for a day. */
export async function newBrowserEmails(): Promise<Date[]> {
  const { sender } = inboxSettings();
  return (await listMessages())
    .filter(
      (message) => message.from.toLowerCase() === sender && message.subject === NEW_BROWSER_SUBJECT
    )
    .map((message) => new Date(message.receivedAt));
}

/** Waits up to `timeoutMs` for the email about a sign-in from a new browser at `since`. */
export async function waitForNewBrowserEmail(since: Date, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await newBrowserEmails()).some((receivedAt) => receivedAt >= since)) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(
    `The email about the new browser did not reach the test inbox within ${timeoutMs / 1000} s. ` +
      "Read the log for access.recorded_browser.failed, and check the email delivery job."
  );
}
