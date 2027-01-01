/**
 * The name of a browser for an email, such as "Chrome on Windows", read from its User-Agent.
 *
 * The caller of a sign-in writes the User-Agent, so nothing of it may reach the email: `bowser`
 * answers a browser that it does not know with text copied from the header. Only names from the
 * library's own lists pass. They are approximate: a tablet can call itself a Mac, and some
 * browsers call themselves Chrome.
 */

import Bowser from "bowser";

/** Real ones are far shorter; the rest of a long one is not read. */
const MAX_USER_AGENT_LENGTH = 512;

const BROWSER_NAMES = new Set(Object.values(Bowser.BROWSER_MAP));
const SYSTEM_NAMES = new Set(Object.values(Bowser.OS_MAP));

/**
 * Null when the library does not know the browser, and for a crawler or an AI agent. Its lists hold
 * those too, and "ClaudeBot signed in" would read like the owner's own connected app.
 */
export function browserName(userAgent: string | null): string | null {
  const header = userAgent?.slice(0, MAX_USER_AGENT_LENGTH);
  if (!header) return null;
  const { browser, os, platform } = Bowser.parse(header);
  if (platform.type === Bowser.PLATFORMS_MAP.bot) return null;
  if (!browser.name || !BROWSER_NAMES.has(browser.name)) return null;
  // "Samsung Internet for Android" names its system already.
  const system =
    os.name && SYSTEM_NAMES.has(os.name) && !browser.name.includes(os.name) ? os.name : null;
  return system ? `${browser.name} on ${system}` : browser.name;
}
