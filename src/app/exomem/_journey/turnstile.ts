"use client";

import { useEffect, useSyncExternalStore } from "react";

// Cloudflare Turnstile for "Start with your email": a Managed widget that stays
// invisible (appearance "interaction-only") unless Cloudflare wants a person to
// click, and then shows its one-click check in the step that waits for it. The
// server checks the token's action, so the widget is rendered with action "start".
//
// The site key is configuration. Local runs and tests set Cloudflare's documented
// test site key; production sets the real one. Without a key there is no widget and
// the request goes without a token, and the server decides (see turnstile.ts).

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const ACTION = "start";

type RenderOptions = {
  sitekey: string;
  action: string;
  appearance: "interaction-only";
  execution: "execute";
  theme: "light" | "dark";
  size: "flexible";
  retry: "never";
  "refresh-expired": "never";
  "refresh-timeout": "never";
  callback: (token: string) => void;
  "error-callback": () => void;
  "expired-callback": () => void;
  "timeout-callback": () => void;
  "before-interactive-callback": () => void;
  "after-interactive-callback": () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: RenderOptions) => string;
  execute: (widgetId: string) => void;
  reset: (widgetId: string) => void;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/** A dropped connection is often back at once, so a failed load is tried again after these pauses. */
const RETRY_AFTER_MS = [500, 2_000];
/** All tries together. A person who has pressed the button waits no longer than this for the script. */
const LOAD_WITHIN_MS = 15_000;

let loading: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= loadWithRetries().finally(() => {
    loading = null;
  });
  return loading;
}

async function loadWithRetries(): Promise<TurnstileApi> {
  const until = Date.now() + LOAD_WITHIN_MS;
  for (const pause of RETRY_AFTER_MS) {
    try {
      return await requestScript(until - Date.now());
    } catch (error) {
      if (Date.now() + pause >= until) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return requestScript(until - Date.now());
}

function requestScript(withinMs: number): Promise<TurnstileApi> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const timer = setTimeout(() => settle("took too long"), withinMs);
    function settle(failure: string) {
      clearTimeout(timer);
      // A script that was given up can still arrive; the page then has what it needs.
      if (window.turnstile) return resolve(window.turnstile);
      script.remove();
      reject(new Error(`turnstile script: ${failure}`));
    }
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => settle("no api");
    script.onerror = () => settle("failed to load");
    document.head.appendChild(script);
  });
}

export class ChallengeError extends Error {}

/** Cloudflare's tokens work for five minutes; one this old is not worth a request. */
const TOKEN_LIFE_MS = 4.5 * 60_000;
/** A check answers within seconds, or asks for a click. One that does neither for so many hangs. */
const ANSWER_WITHIN_S = 30;
/** A slow phone answers by then. A press after it does not wait for the same check, but starts anew. */
const SLOW_S = 10;

/** Where the check runs until it wants a person: in the page, and in nobody's way. */
function outOfSight(): HTMLElement {
  const host = document.createElement("div");
  host.inert = true;
  host.style.cssText = "position:fixed;top:0;left:0;width:300px;height:0;overflow:hidden";
  return document.body.appendChild(host);
}

/**
 * The bot check of this document. It outlives the page and the step: it starts when a person
 * touches an email field, on the landing too, and the token is usually there when they send. While a
 * field or a step can still send, a token that is too old is replaced. A check that wants a click
 * moves into the step that waits for it, and only then.
 */
export class BotCheck {
  private widget: { api: TurnstileApi; id: string; host: HTMLElement } | null = null;
  private ready: { token: string; until: number } | null = null;
  /** From the load of the script to the answer. */
  private running = false;
  private wantsPerson = false;
  /** The seconds for which the running check has been silent, with the page in view. */
  private silent = 0;
  private clock: ReturnType<typeof setInterval> | undefined;
  private waiting: { resolve: (token: string) => void; reject: (e: Error) => void } | null = null;
  /** The open step's place for a check that wants a click. */
  private place: HTMLElement | null = null;
  private asks = false;
  /** How many open fields and steps can send an email now. */
  private users = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly siteKey: string | null) {}

  /** An open field or step can send an email, until it calls the returned function. */
  readonly use = () => {
    this.users += 1;
    return () => void (this.users -= 1);
  };

  /** Gets a token ready, unless one is or a check runs. */
  prepare() {
    if (this.siteKey && !this.fresh() && !this.running) void this.run();
  }

  /** One token for one request: the prepared one, or the next. "" when no site key is set. */
  token(): Promise<string> {
    if (!this.siteKey) {
      console.error("[exomem] NEXT_PUBLIC_EXOMEM_TURNSTILE_SITE_KEY is not set");
      return Promise.resolve("");
    }
    const token = this.fresh();
    this.ready = null;
    if (token) return Promise.resolve(token);
    this.settle(new ChallengeError("another request came"));
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
      if (this.running && this.wantsPerson) this.show();
      else if (!this.running || this.silent >= SLOW_S) void this.run();
    });
  }

  /** The step that opens gives its place, and takes it back with null: a ref callback. */
  readonly offer = (place: HTMLElement | null) => {
    if (this.widget && this.widget.host === this.place) {
      // The check goes with the step, and can no longer answer.
      this.remove();
      this.running = false;
      this.settle(new ChallengeError("challenge removed"));
    }
    this.place = place;
    if (this.waiting && this.running && this.wantsPerson) this.show();
  };

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  /** The open step shows the check, and the person has to press it. */
  readonly asking = () => this.asks;

  private ask(asks: boolean) {
    if (this.asks === asks) return;
    this.asks = asks;
    for (const listener of this.listeners) listener();
  }

  private fresh(): string | null {
    return this.ready && Date.now() < this.ready.until ? this.ready.token : null;
  }

  private settle(outcome: string | Error) {
    const waiting = this.waiting;
    this.waiting = null;
    if (typeof outcome === "string") waiting?.resolve(outcome);
    else waiting?.reject(outcome);
  }

  private async run() {
    this.running = true;
    this.wantsPerson = false;
    try {
      const api = await loadTurnstile();
      // A token works once, and the widget gives the next one only after a reset.
      if (this.widget) api.reset(this.widget.id);
      else this.render(api, outOfSight());
      this.start(api);
    } catch {
      this.fail("challenge unavailable");
    }
  }

  private start(api: TurnstileApi) {
    this.countSilence();
    api.execute(this.widget!.id);
  }

  /** From here on: a check that stays silent is given up, unless it waits for a person's click. */
  private countSilence() {
    clearInterval(this.clock);
    this.silent = 0;
    this.clock = setInterval(() => {
      if (!this.running || this.wantsPerson) return clearInterval(this.clock);
      // A browser holds up a page that nobody sees, and Cloudflare's script with it.
      if (document.visibilityState !== "visible") return;
      this.silent += 1;
      if (this.silent >= ANSWER_WITHIN_S) this.fail("challenge took too long");
    }, 1_000);
  }

  private fail(why: string) {
    this.running = false;
    // The next one starts out of sight again.
    if (this.widget && this.widget.host === this.place) this.remove();
    this.settle(new ChallengeError(why));
  }

  /** A widget cannot move, so the step gets one of its own. */
  private show() {
    const { widget, place } = this;
    if (!widget || !place || widget.host === place) return;
    this.remove();
    try {
      this.render(widget.api, place);
      this.wantsPerson = false;
      this.start(widget.api);
    } catch {
      this.fail("challenge unavailable");
    }
  }

  private remove() {
    if (!this.widget) return;
    const { api, id, host } = this.widget;
    this.widget = null;
    this.ask(false);
    api.remove(id);
    if (host !== this.place) host.remove();
  }

  private render(api: TurnstileApi, host: HTMLElement) {
    const theme =
      document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    /** A widget that was removed says nothing more. */
    const live =
      <T extends unknown[]>(answer: (...values: T) => void) =>
      (...values: T) => {
        if (this.widget?.host === host) answer(...values);
      };
    const id = api.render(host, {
      sitekey: this.siteKey!,
      action: ACTION,
      appearance: "interaction-only",
      execution: "execute",
      theme,
      size: "flexible",
      // By default Cloudflare's script starts again by itself, on every page and without an end:
      // after an error, an old token, and a click that did not come.
      retry: "never",
      "refresh-expired": "never",
      "refresh-timeout": "never",
      callback: live((token: string) => {
        this.running = false;
        // What a person pressed is done with; the next check runs out of sight again.
        if (host === this.place) this.remove();
        if (this.waiting) this.settle(token);
        else this.ready = { token, until: Date.now() + TOKEN_LIFE_MS };
      }),
      "error-callback": live(() => this.fail("challenge error")),
      "timeout-callback": live(() => this.fail("challenge timed out")),
      "expired-callback": live(() => {
        this.ready = null;
        // Else the next token comes when somebody asks for it.
        if (this.users && document.visibilityState === "visible") this.prepare();
      }),
      "before-interactive-callback": live(() => {
        this.wantsPerson = true;
        if (host === this.place) this.ask(true);
        else if (this.waiting) this.show();
      }),
      "after-interactive-callback": live(() => {
        this.wantsPerson = false;
        this.countSilence();
      }),
    });
    this.widget = { api, id, host };
  }
}

export const botCheck = new BotCheck(
  process.env.NEXT_PUBLIC_EXOMEM_TURNSTILE_SITE_KEY?.trim() || null
);

/**
 * The place for the check in a step that sends an email, and whether it waits for a click there.
 * `sends`: the step that shows can send one.
 */
export function useBotCheck(sends: boolean) {
  useEffect(() => (sends ? botCheck.use() : undefined), [sends]);
  const asking = useSyncExternalStore(botCheck.subscribe, botCheck.asking, () => false);
  return { place: botCheck.offer, asking };
}
