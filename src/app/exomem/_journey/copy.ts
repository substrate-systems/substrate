// The words on every journey step, verbatim from the Journey board (copy() in
// docs/exomem-design/reference/boards/Journey-Page.dc.html, Appendix A of the
// handoff README). Names, dates and time limits arrive as arguments: the caller
// computes them at render from data, and nothing here holds a value.

import type { StartLimit } from "@/lib/exomem/access-limits";

/** The board's retry label, on "That didn’t finish" and wherever a step can be tried again. */
export const TRY_AGAIN = "Try again";

/** Beside the waiting dot, while a page checks something that takes no more than a moment. */
export const ONE_MOMENT = "One moment";

/** The Journey board's own name for an app it cannot name ("other" in its APPS). */
export const UNNAMED_APP = "your app";

/** The wordmark's link names, which say where it goes. The board draws no names. */
export const wordmarkCopy = {
  home: "Evermatter home",
  landing: "Evermatter main page",
};

export const startCopy = {
  web: {
    title: "Start with your email",
    lede: "Your Evermatter is tied to this email. New or returning, it’s the same step. No password.",
    primary: "Email me a code",
  },
  app: (app: string) => ({
    title: `Connect ${app} to your memory`,
    lede: "Sign in with the email your Evermatter is tied to. You’ll come straight back here.",
    primary: "Email me a sign-in code",
  }),
  emailLabel: "Email",
  /** Between the email and a passkey, which are two ways to the same place. */
  or: "or",
  reviewerLink: "App reviewer? Sign in here",
  switched: (email: string) => `Signed out of ${email}. Enter the email you want to use.`,
};

/** The line under an email field (email-check.ts), verbatim from the landing page's design. */
export const emailCheckCopy = {
  empty: "Type your email.",
  noAt: "An address needs an @.",
  noName: "The name before the @ is missing.",
  manyAts: "One @ is enough.",
  noDomain: "Add what comes after the @.",
  noEnding: "Add the ending, such as .com.",
  wrongEnding: "That ending is not right.",
  /** The suggested address follows, as a button that fills the field. */
  didYouMean: "Did you mean",
};

export const sentCopy = {
  /**
   * The board says "Check your email". The step is the same for every address and claims nothing
   * about it: an owner, an admitted or an invited person gets a code, a person on the waitlist
   * gets an email that says what happens next (deviation (j)). So the heading stays true for every
   * outcome.
   */
  title: "Check your email",
  /** An app's sign-in names the app that waits for it. */
  titleForApp: (app: string) => `Check your email to connect ${app}`,
  sentTo: "Sent to",
  /** The step opens at once, and the server has not answered yet. */
  sendingTo: "Sending to",
  sending: "Sending…",
  /** Over Cloudflare's own check, on the rare day that it wants one. */
  oneClick: "Cloudflare needs one click first. Then we send the email.",
  change: "Change",
  spam: "Nothing after a minute? Look in spam.",
  resend: "Send again",
  resendIn: (wait: string) => `Send again ${wait}`,
  differentEmail: "Use a different email",
};

/**
 * The code field on the steps that wait for the email. The code is the only way in, and it works
 * only in the window that asked for it, so an app's own browser window finishes there too.
 */
export const codeCopy = {
  /** The field's name for a screen reader. */
  label: "Sign-in code",
  working: "Checking…",
  /**
   * Every refusal, whatever its cause: the server never says which part was wrong, and its try
   * limit can be spent where this page did not count, so the line offers a new email too.
   */
  wrong: "That code didn’t work. Check it, or send a new one.",
  /** No code can work in this window any more, so the next step is a new email. */
  spent: {
    expired: "This code has expired. Send a new one.",
    tries: "Too many tries. Send a new code.",
  },
  /** After codes from two emails were refused: support can lift a lock that the page cannot see. */
  stuck: "Codes from your emails keep failing?",
  support: "Ask support to unlock sign-in",
};

/**
 * A request that a limit refused sent nothing, and each line says so. No line says the
 * address was emailed: every limit counts requests, and a waiting or invited person gets at
 * most one email per window however often they ask.
 */
export const limitedCopy = {
  title: {
    address: "That’s enough requests for now",
    browser: "Give it a minute",
    ip: "Too many requests",
  } satisfies Record<StartLimit, string>,
  lede: {
    address:
      "This address was asked for several times this hour, so we didn’t send another. Use the latest email from us, or check spam.",
    browser: "You asked a moment ago, so we didn’t send this one.",
    ip: "Too many requests from your network, so we didn’t send an email.",
  } satisfies Record<StartLimit, string>,
  /**
   * After a request that got no answer: the page cannot know whether it arrived. If it did, the
   * code of its email lacks the cookie that the answer brings, and an earlier code is spent. If it
   * did not, an earlier code still works.
   */
  ledeCodeInDoubt: {
    address:
      "This address was asked for several times this hour, so we didn’t send another. If the code from your latest email doesn’t work here, send again when you can.",
    browser:
      "You asked a moment ago, so we didn’t send this one. If the code from your latest email doesn’t work here, send again when you can.",
    ip: "Too many requests from your network, so we didn’t send an email. If the code from your latest email doesn’t work here, send again when you can.",
  } satisfies Record<StartLimit, string>,
  /** `when` is a duration in words (`waitInWords`), never a clock reading that could be mistaken for a time of day. */
  wait: (when: string) => `You can ask again ${when}.`,
  nowAllowed: "You can ask again now.",
};

/** A wait as "in about 1 minute" or "in 59 minutes": a duration, so it cannot be read as a clock time. */
export function waitInWords(seconds: number): string {
  const minutes = Math.ceil(Math.max(0, seconds) / 60);
  return minutes <= 1 ? "in about 1 minute" : `in ${minutes} minutes`;
}

/**
 * A resend button's wait: a ticking "in 0:42" for a minute or less, where a countdown reads as
 * one, and a duration in words beyond that, where "in 59:35" would read as a time of day.
 */
export function resendWait(seconds: number): string {
  const left = Math.max(0, Math.ceil(seconds));
  if (left > 60) return waitInWords(left);
  return `in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

export const reviewerCopy = {
  title: "Sign in as a reviewer",
  lede: "For app directory reviewers. Use the username and password from our submission notes.",
  note: "It’s a sample account with example notes, already subscribed, so there is no checkout.",
  username: "Reviewer username",
  password: "Reviewer password",
  primary: "Sign in as reviewer",
  back: "Back to email sign-in",
  failedOnWeb: "That didn’t work. Check the username and password.",
  failedInApp: (app: string, requestLife: string) =>
    `That didn’t work. Check the username and password. If this page is older than ${requestLife}, start again from ${app}.`,
};

export const inviteCopy = {
  /**
   * An invitation with no inviter (the operator's). The board draws only a friend's
   * ("Alex invited you to Exomem"); this is the subject of email 02, listed as a deviation.
   */
  standardTitle: "You’re invited to Evermatter",
  friendTitle: (by: string) => `${by} invited you to Evermatter`,
  lede: "A knowledge base that every assistant you use shares. It keeps where each thing came from, and what changed.",
  accept: "Accept invitation",
  price: {
    friend: (by: string) => `Friend price from ${by}`,
    covered: (by: string) => `Covered by ${by}`,
    /** The Exomem price is monthly; the invitation emails write it the same way. */
    perMonth: (amount: string) => `${amount} a month`,
    nothingToPay: "Nothing to pay",
    atCheckout: "Shown at checkout",
    whileSubscribed: "For as long as you stay subscribed.",
    whileCovered: "For as long as it’s covered. We’ll email you before that changes.",
    exactAtCheckout: "Paddle shows the exact amount before you pay.",
  },
  existing: {
    title: "You already have Evermatter",
    lede: (by: string) =>
      `${by}’s invitation can’t start a second one, but ${by}’s friend price can go on the plan you have. It starts with your next payment.`,
    useFriendPrice: (by: string) => `Use ${by}’s friend price`,
    keep: "Keep my plan as it is",
    /**
     * Not drawn by the board (design.md deviation (o)): an invitation that offers the
     * plan nothing, and an owner who has not signed in yet.
     */
    noOffer: (by: string | null) =>
      `${by ? `${by}’s invitation` : "This invitation"} can’t start a second one, and it doesn’t change the plan you have.`,
    unchecked: (by: string) =>
      `${by}’s invitation can’t start a second one. We couldn’t check just now whether ${by}’s friend price fits the plan you have.`,
    otherPrice: (by: string) =>
      `${by}’s invitation can’t start a second one, and ${by}’s friend price doesn’t apply to the plan you have.`,
    signIn: (by: string | null) =>
      `Sign in to answer ${by ? `${by}’s invitation` : "this invitation"}, then open it again from the email.`,
    signInPrimary: "Sign in",
    /** The friend price may already be on the plan when the answer fails, so no "Nothing changed". */
    notFinished: "That didn’t finish. Try again in a minute.",
    notOffered: "The friend price doesn’t apply to the plan you have.",
  },
  applied: {
    title: "Friend price added",
    lede: (by: string) =>
      `${by}’s friend price starts with your next payment. Paddle sends the new amount on your receipt.`,
    done: "friend price · from your next payment",
  },
  /** Not drawn by the board (design.md deviation (o)): no live subscription to change yet. */
  appliedOnResubscribe: {
    title: "Friend price added",
    lede: (by: string) => `${by}’s friend price applies when you subscribe.`,
    done: "friend price · at checkout",
  },
  kept: {
    title: "Nothing changed",
    lede: "Your plan stays as it is. The invitation is used up, so nobody else can use it.",
  },
  home: "Go to Home",
  accepting: {
    title: "Setting up your Evermatter",
    lede: "This takes a few minutes. You can close this page and come back. Then add it to your assistant.",
    waiting: "Starting",
  },
  unusable: {
    title: "This invitation can’t be used",
    lede: "It has expired, or it was already used. Ask the person who invited you for a new one, or start with your email.",
    primary: "Start with your email",
  },
};

export const signedInCopy = {
  prefix: "Signed in as ",
  separator: " · ",
  switchAccount: "Switch account",
};

export const subscribeCopy = {
  title: "Subscribe to finish setting up",
  /**
   * An account that holds a friend offer. The usual price would be wrong for this person,
   * so the step shows the friend price card with the amount left to checkout.
   */
  friendLede: (by: string) =>
    `${by}’s friend price is applied at checkout. Cancel any time through Paddle. Then add it to your assistant.`,
  primary: "Subscribe",
  notNow: "Not now",
};

/** The two assistants with a plugin, in the order the choose step lists them. */
export type PluginApp = "claude" | "openai";

export const chooseCopy = {
  // The hard space puts the break after "to", as in the design. Both breaks are equally even, so
  // without it the rounding of a window's width would choose.
  title: "Add Evermatter\u00a0to your assistant",
  lede: "Your Evermatter is ready. Pick where you’ll use it first; you can add more any time.",
  rows: {
    claude: { also: "also Claude Code, Desktop and Cowork", glyph: "C" },
    openai: { also: "also Codex", glyph: "G" },
  } satisfies Record<PluginApp, { also: string; glyph: string }>,
  open: (app: string) => `Open ${app}`,
  connected: "connected ✓",
  other: {
    name: "Another app",
    also: "any app that supports MCP",
    glyph: "+",
    cta: "Show address",
  },
};

/**
 * Where a published listing opened, for each app in CLIENT_PLATFORM_LISTING_URLS: at Exomem
 * itself, so the board's "Find Exomem" step is gone (design.md (ax)).
 */
const AT_LISTING: Partial<Record<PluginApp, string>> = {
  openai:
    "ChatGPT opened in a new tab, at the plugin directory page for Evermatter. Press Connect.",
};

export const waitingCopy = {
  title: (app: string) => `Finish in ${app}`,
  /** Where the app's connector settings opened. */
  where: {
    claude:
      "Claude opened in a new tab, at Customize, then Connectors. If Evermatter is in the list, press Connect.",
    openai: "In ChatGPT, open the plugin directory. Find Evermatter and press Connect.",
  } satisfies Record<PluginApp, string>,
  atListing: AT_LISTING,
  /** Above the address, for a Claude account that has no Evermatter in its list yet. */
  addToClaude:
    "If it isn’t in the list, press “+ Add”, then “Add custom connector”, and paste this address.",
  then: (app: string) => `${app} then opens a page here to confirm.`,
  pickAnother: "Pick another app",
  waitingFor: (app: string) => `Waiting for ${app}…`,
};

export const otherAppCopy = {
  title: "Add Evermatter to your app",
  lede: "Paste this address into the app’s connector or MCP settings. The app then opens a page here to confirm.",
};

export const joinedCopy = {
  title: (app: string) => `${app} is connected.`,
  lede: "Try it: ask it to remember something today, then ask again tomorrow.",
  /** The board's lede, when the cell can take the level now. */
  ledeSaving:
    "Without the plugin, your app needs instructions. Pick how much it joins in; we save your choice.",
  /** Without the save promise while the level cannot be saved (design.md deviation (l)). */
  ledeWithoutPlugin: "Without the plugin, your app needs instructions. Pick how much it joins in.",
  /** A level belongs to every app of a kind, "chat apps" or "coding agents". */
  saved: (apps: string) => `Saved for all your ${apps}.`,
  /** Not drawn by the board (design.md deviation (l)). */
  notSaved: "Not saved yet: your Evermatter can’t take it now.",
  done: (app: string) => `${app} · memory on`,
  home: "Go to Home",
  addToo: (app: string) => `Add ${app} too`,
  another: "Add another app",
  levelsLabel: "How much your app uses Evermatter",
  instructions: (level: string) => `${level} instructions`,
  characters: (count: string) => `${count} characters`,
  paste: "Paste it into the app’s instructions, or its rules file (AGENTS.md).",
  copy: "Copy",
  copied: "Copied",
};

export const consentCopy = {
  title: (app: string) => `Connect ${app} to your memory`,
  lede: "Everything you’ve kept, available in every session.",
  connect: "Connect",
  connecting: "Connecting…",
  notNow: "Not now",
  scopes: {
    recall: "Recall what you’ve kept",
    save: "Save new things, with their source",
    why: "Show why it believes something",
    paused: "paused",
    footnote: "Nothing is deleted or overwritten without you.",
  },
  again: {
    title: (app: string) => `${app} is already connected`,
    lede: "Connect again only if it stopped working. Its old access is replaced.",
    primary: "Connect again",
    keep: "Keep it as it is",
  },
  preparing:
    "Your Evermatter is still starting. Connect now: its tools start working within a few minutes, and we’ll email you when it’s ready.",
  /** For any other cell that is not running: no email says when it is back. */
  notRunning:
    "Your Evermatter isn’t running right now. Connect now: its tools start working once it runs.",
  readOnly: {
    lede: "You can still connect. It recalls but doesn’t save until billing is fixed.",
    notice: (until: string | null) =>
      until && until !== unknownDate
        ? `Your last payment failed. Evermatter is read-only while Paddle retries, until ${until}; after that the subscription ends.`
        : "Your last payment failed. Evermatter is read-only while Paddle retries. We don’t know when retries will end; the subscription ends after that.",
    fixBilling: "Fix billing",
  },
  /** At the foot of every step of an app's request. */
  requestFrom: (origin: string) => `Request from ${origin}`,
  /** The names of the card's lines about the app: where the answer goes comes first. */
  origin: {
    destination: "Sends you back to",
    /** A name that Evermatter does not vouch for (deviation (i) in the change's design). */
    claimedName: "App-supplied name",
    /** A CIMD app: the host its client document came from, which Evermatter did verify. */
    vouchedHost: "Verified host",
  },
};

/** An app that asks to connect, and where the answer to its request goes. */
export type RequestOrigin = {
  displayName: string;
  loopback: boolean;
  /** A host, or the scheme of an app on this device (`ownScheme`). */
  redirectHost: string;
  ownScheme: boolean;
};

/**
 * A redirect to an app's own scheme. It says that it is a scheme: an app may own any, and
 * `claude.ai:` must not read as a web address.
 */
export const schemeCopy = (scheme: string): string => `an app on this device (scheme “${scheme}:”)`;

/** Where the answer goes, which the app cannot make up. */
export function destinationCopy(app: RequestOrigin): string {
  if (app.loopback) return "this computer";
  return app.ownScheme ? schemeCopy(app.redirectHost) : app.redirectHost;
}

/** The same for the foot, where an app on this computer goes by its name too. */
export const requestOriginCopy = (app: RequestOrigin): string =>
  app.loopback ? `${app.displayName} on ${destinationCopy(app)}` : destinationCopy(app);

export const handbackCopy = {
  title: "Connected.",
  web: {
    lede: (app: string) => `Taking you back to ${app}…`,
    done: (app: string) => `If nothing happens, return to ${app}. It’s connected.`,
  },
  loopback: {
    lede: (app: string) => `Back to your terminal: ${app} finishes there.`,
    done: (app: string) => `${app} · memory on`,
  },
  declined: {
    title: (app: string) => `${app} isn’t connected`,
    lede: (app: string) =>
      `Nothing was shared. We told ${app} you said no. You can close this tab.`,
    ledeLoopback: (app: string) =>
      `Nothing was shared. Back in your terminal, ${app} stops waiting.`,
    connectAfterAll: "Connect after all",
  },
  kept: {
    title: "Nothing changed",
    lede: (app: string) => `${app} keeps the connection it has. You can close this tab.`,
    done: (app: string) => `${app} · still connected`,
  },
};

export const breakCopy = {
  /**
   * Connect's answer never reached the page: the server may have connected the app, so
   * the page claims no rollback. Not drawn by the board (design.md deviation (m)).
   */
  unconfirmed: {
    title: (app: string) => `We couldn’t confirm whether ${app} connected`,
    lede: (app: string) => `Start again from ${app}.`,
  },
  connectError: {
    title: "That didn’t finish",
    lede: (app: string) =>
      `Evermatter had a problem on our side while connecting ${app}. Nothing changed. Try again in a minute.`,
    notice: "If it keeps happening, our status page says what we know.",
    retry: TRY_AGAIN,
    statusPage: "Status page ↗",
  },
  ended: {
    title: "Your subscription has ended",
    lede: (until: string, app: string) =>
      `Your memory is read-only and kept until ${until}. Export it any time before then, or resubscribe to connect ${app}.`,
    /** The lede while Home offers no export (design.md deviation (s)). */
    ledeWithoutExport: (until: string, app: string) =>
      `Your memory is read-only and kept until ${until}. Resubscribe to connect ${app}.`,
    /** Added to the lede when the account holds a friend offer, which checkout applies again. */
    friendBack: (by: string) => ` ${by}’s friend price comes back if you do.`,
    /**
     * The lede while no checkout can start, so nothing offers resubscribing; Home's ended
     * banner says the same. Without a kept date it says only that the memory is read-only
     * (design.md (af)).
     */
    ledeWithoutCheckout: (until: string | null, exportOffered: boolean) =>
      until
        ? `Your memory is read-only and kept until ${until}.${exportOffered ? " Export it any time before then." : ""}`
        : "Your memory is read-only.",
    resubscribe: "Resubscribe",
  },
  paused: {
    title: "Your subscription is paused",
    lede: (app: string) => `Your memory is kept and readable. Resume it to connect ${app}.`,
    resume: "Resume subscription",
  },
  suspended: {
    title: "This Evermatter is suspended",
    lede: (app: string) =>
      `It can’t connect to ${app} while it’s suspended. Your memory is safe, and you can still export it.`,
    /** The lede while Home offers no export (design.md deviation (s)). */
    ledeWithoutExport: (app: string) =>
      `It can’t connect to ${app} while it’s suspended. Your memory is safe.`,
    notice: (reference: string) =>
      `Write to support and quote ${reference}. We’ll tell you why it was suspended and what happens next.`,
    contact: "Contact support",
  },
  expired: {
    title: "This request has ended",
    lede: (requestLife: string, app: string) =>
      `Connection requests last up to ${requestLife}. Start again from ${app}, and it will bring you back here.`,
  },
  export: "Export your memory",
  /** The same button, to Home, while Home offers no export (design.md deviation (s)). */
  home: "Go to Home",
  /** A web start names no app: the break steps say "your assistant". */
  webApp: "your assistant",
};

/**
 * The authorization endpoint's answer to an app it does not know or no longer admits.
 * Not drawn by the board (design.md deviation (n)).
 */
export const unknownAppCopy = {
  title: "Evermatter doesn’t recognise this app",
  lede: "Remove the connection from the app, then add it again. The app then opens a page here to confirm.",
};

/**
 * Where the authorization endpoint sends a request that failed before consent, for an app that
 * opens by its own address scheme: the error would otherwise launch that app with no page here
 * first. Not drawn by the board; listed for the owner's approval.
 */
export const cannotStartCopy = {
  title: "That didn’t start",
  lede: "Start again from the app.",
};

/**
 * Failures the boards do not draw. Each follows the board's own wording ("That
 * didn’t work.", "Try again in a minute.") and is listed for the owner's approval.
 * The failed bot check has its own wording: it says that no email was sent and why.
 */
export const failureCopy = {
  /** The bot check failed, or its widget could not run: no email was sent. */
  challenge:
    "We couldn’t confirm this browser is a person, so we didn’t send an email. Try again, or use another browser if it keeps failing.",
  /** The server refused an address the browser accepted; no email was sent. */
  invalidEmail: "Check the address. It doesn’t look like an email address.",
  generic: "That didn’t work. Try again in a minute.",
  /**
   * A sign-in link from an email sent before sign-in moved to codes. That email also carried a
   * code, which still works in the window that asked for it, so the line points there first.
   */
  linkRetired:
    "Sign-in links no longer work. Type the code from that email in the window where you asked for it, or enter your email for a new one.",
  /** Unchanged from the page this journey replaces. */
  invitationNotReady: "Your invitation is fine — Evermatter itself is not ready to open it yet.",
};

/** A date the account does not know yet (Known with a reason), in a sentence that needs one. */
export const unknownDate = "a date not known yet";

export const sourceCopy = {
  title: "Source code",
  description:
    "The two repositories that make up Evermatter, the licence of each, and the terms in plain words.",
} as const;

export const notFoundCopy = {
  tab: "Page not found",
  title: "This page isn’t here",
  home: "Go to Home",
  main: "Evermatter main page",
} as const;

/** While the browser itself reports no connection. */
export const offlineCopy = {
  title: "You’re offline",
  lede: "This page comes back by itself when you’re online. Nothing you did is lost.",
  waiting: "Waiting for a connection",
} as const;
