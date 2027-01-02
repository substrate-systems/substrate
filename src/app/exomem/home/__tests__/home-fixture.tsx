import assert from "node:assert/strict";
import { after, afterEach, before, mock, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { cardCopy } from "../../_factors/copy";
import { lockCopy } from "../../_lock/copy";
import type { HomePage } from "../home-frame";
import { browserStorageDouble } from "../../../../lib/exomem-hosted/__tests__/browser-import-doubles";
// Home itself runs for real against stand-ins for the browser's private storage and the
// hosted routes it reads. Stylesheets are stood in for, since this runner loads no CSS.
before(() => {
  for (const path of [
    "../home.module.css",
    "../home-frame.module.css",
    "../home-web.module.css",
    "../home-library.module.css",
    "../home-collections.module.css",
    "../home-plans.module.css",
    "../home-pages.module.css",
    "../home-placeholders.module.css",
    "../home-storage.module.css",
    "../home-import.module.css",
    "../account-email-change.module.css",
    "../../_factors/factors.module.css",
    "../../_lock/lock.module.css",
    "../../_journey/journey.module.css",
    "../../../../components/exomem/AddressField.module.css",
    "../../../../components/exomem/AliveGraph.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/Card.module.css",
    "../../../../components/exomem/CheckoutInline.module.css",
    "../../../../components/exomem/CodeSlots.module.css",
    "../../../../components/exomem/FilterChip.module.css",
    "../../../../components/exomem/FlowField.module.css",
    "../../../../components/exomem/IconButton.module.css",
    "../../../../components/exomem/LiveLine.module.css",
    "../../../../components/exomem/Mark.module.css",
    "../../../../components/exomem/Modal.module.css",
    "../../../../components/exomem/Notice.module.css",
    "../../../../components/exomem/PairedTiles.module.css",
    "../../../../components/exomem/PhoneSheet.module.css",
    "../../../../components/exomem/Popover.module.css",
    "../../../../components/exomem/RadioCard.module.css",
    "../../../../components/exomem/Row.module.css",
    "../../../../components/exomem/SegmentedSwitch.module.css",
    "../../../../components/exomem/SourceOffer.module.css",
    "../../../../components/exomem/Switch.module.css",
    "../../../../components/exomem/TagChip.module.css",
    "../../../../components/exomem/TextField.module.css",
    "../../../../components/exomem/ThemeToggle.module.css",
    "../../../../components/exomem/Transitions.module.css",
    "../../../../components/exomem/phone.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("posthog-js", {
    defaultExport: { capture() {}, get_distinct_id: () => null },
  });
  mock.module("next/link", {
    defaultExport: ({ prefetch: _prefetch, ...link }: { href: string; prefetch?: boolean }) =>
      createElement("a", link),
  });
});
after(() => mock.reset());

let cleanup: (() => Promise<void>) | null = null;
/** Ends the page of a test that opens more than one. */
export async function unmount() {
  await cleanup?.();
  cleanup = null;
}
afterEach(unmount);

// JSDOM does not run frames. Advance the frame that rescues focus after React removes a control.
export function nextFrame(t: TestContext) {
  const frames: FrameRequestCallback[] = [];
  t.mock.method(globalThis, "requestAnimationFrame", (frame: FrameRequestCallback) =>
    frames.push(frame)
  );
  return async () =>
    act(async () => {
      for (const frame of frames.splice(0)) frame(performance.now());
    });
}

const isSection = (dialog: Element) =>
  [cardCopy.title, lockCopy.sectionTitle].includes(dialog.querySelector("h2")?.textContent ?? "");

/** The dialog that asks something now. A security section's own pane shows again when it ends. */
export function openDialog() {
  return [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].find(
    (dialog) => !isSection(dialog)
  );
}

export const BILLING = { source: "paddle", checkoutAvailable: true, portalAvailable: true };

export const OWNER = {
  kind: "owner",
  email: "owner@example.test",
  timeZone: { value: null, reason: "not_recorded" },
  supportReference: "EX-7Q4M",
  step: "connect",
  plan: {
    source: "paddle",
    name: { value: "Evermatter · monthly", reason: null },
    priceId: { value: "pri_example", reason: null },
    friendPrice: { offered: false, applied: false, inviterName: null },
  },
  nextPaymentAt: { value: "2026-10-31T09:00:00Z", reason: null },
  nextPaymentAmount: { value: null, reason: "not_reported" },
  readOnlyUntil: { value: null, reason: "not_past_due" },
  endsAt: { value: null, reason: "not_ending" },
  endedAt: { value: null, reason: "not_ended" },
  keptUntil: { value: null, reason: "not_ended" },
  reviewerEndsAt: { value: null, reason: "not_reviewer" },
  monthlyUpdateEmail: { enabled: false, invited: false },
};

export const CLAUDE = {
  id: "claude",
  displayName: "Claude",
  displayNameSource: "platform",
  kind: "web",
  platform: "claude",
  context: "conversation",
  redirectHosts: ["claude.ai"],
  redirectSchemes: [],
  connectedAt: "2026-01-01T00:00:00Z",
  lastUsedAt: null,
  session: { state: "signed_in", since: null },
};

export const CLAUDE_CODE = {
  id: "claude-code",
  displayName: "Claude Code",
  displayNameSource: "platform",
  kind: "local",
  context: "coding",
  redirectHosts: [],
  redirectSchemes: [],
  connectedAt: "2026-01-01T00:00:00Z",
  lastUsedAt: null,
  session: { state: "signed_in", since: null },
};

export const LAPTOP = {
  id: "11111111-1111-4111-8111-111111111111",
  credentialId: "AQIDBAUGBwgJCgsMDQ4PEA",
  name: "Laptop",
  attachment: "platform",
  transports: ["internal"],
  aaguid: "00000000-0000-0000-0000-000000000000",
  backupEligible: false,
  backedUp: false,
  userVerified: true,
  prfEnabled: false,
  createdAt: "2026-01-01T00:00:00Z",
  lastUsedAt: null,
  status: { state: "active" },
};

export const FACTORS = {
  success: true,
  tenantId: null,
  card: {
    session: "owner",
    pendingEnrolment: false,
    passkeys: [],
    authenticatorApp: null,
    codeKeys: [],
    highestCodeKeyVersion: 0,
    methods: ["email"],
    authenticatedAt: null,
    factorCheckedAt: null,
    mailboxProofUntil: null,
    recommendationDismissedAt: "2026-01-01T00:00:00Z",
    recovery: null,
    reset: null,
  },
  factorsOn: false,
  resetAvailable: false,
  passkeysOffered: false,
  webauthn: null,
};

type ExportView = Record<string, unknown>;
type ExportPost = {
  body: Record<string, unknown>;
  headers: Record<string, string>;
};

function packing(body: Record<string, unknown>): ExportView {
  const exportId = String(body.export_id);
  return {
    state: "packing",
    export_id: exportId,
    requested_at: "2026-10-12T09:00:00Z",
    pauses_assistants: true,
    format: "age-v1",
    new_export_format: "age-v1",
    new_export_supersedes: exportId,
  };
}

export function protectedExport(state: "ready" | "expired", exportId: string): ExportView {
  return {
    state,
    export_id: exportId,
    requested_at: "2026-10-12T09:00:00Z",
    ...(state === "ready"
      ? {
          ready_at: "2026-10-12T09:30:00Z",
          expires_at: "2026-10-14T09:30:00Z",
          archive_bytes: 1024,
          archive_sha256: "b".repeat(64),
        }
      : { expires_at: null }),
    pauses_assistants: true,
    format: "age-v1",
    new_export_format: "age-v1",
    new_export_supersedes: exportId,
  };
}

// The tenant lock's routes, for a test whose cell is locked: its status and a recovery-code wrap.
export type LockedRoutes = { status: Record<string, unknown>; codeWrap: Record<string, unknown> };

function homeApi(
  initialExport: ExportView,
  lock?: LockedRoutes,
  factors: object = FACTORS,
  accountRead?: Promise<void>,
  apps: object[] = []
) {
  let current = initialExport;
  let answerExportPost: ((body: Record<string, unknown>) => Response) | null = null;
  const exportPosts: ExportPost[] = [];
  const factorDeletes: { path: string; body: Record<string, unknown> | undefined }[] = [];
  let answerFactorDelete: ((count: number) => Response | null) | null = null;
  let codeUnlocks = 0;
  const unexpected: string[] = [];
  const receive: typeof fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    if (path === "/api/evermatter/status" && method === "GET") {
      return Response.json({
        status: { state: "ready", code: "CELL_READY", retryable: false },
        importAvailable: true,
        storage: null,
        export: current,
        cloudConnectorUrl: "https://cloud.example.test/mcp/v1",
        runningRelease: null,
        ...(lock ? { tenantLock: true, lockNotices: [] } : {}),
      });
    }
    if (lock && path === "/api/exomem/cloud/lock" && method === "GET") {
      return Response.json({ success: true, ...lock.status });
    }
    if (lock && path === "/api/exomem/cloud/lock/unlock/code" && method === "POST") {
      codeUnlocks += 1;
      return Response.json({ success: true, ...lock.codeWrap });
    }
    if (path.startsWith("/api/evermatter/access/factors/") && method === "DELETE") {
      factorDeletes.push({ path, body });
      return answerFactorDelete?.(factorDeletes.length) ?? Response.json({ success: true });
    }
    if (path === "/api/evermatter/account" && method === "GET") {
      await accountRead;
      return Response.json({
        account: OWNER,
        billing: BILLING,
      });
    }
    if (path === "/api/evermatter/apps" && method === "GET") return Response.json({ apps });
    if (path === "/api/evermatter/cloud/imports" && method === "GET") {
      return Response.json({ import: null });
    }
    if (path === "/api/evermatter/account/email-change" && method === "GET") {
      return Response.json({ success: true, pending: null, receipts: null });
    }
    if (path === "/api/evermatter/access/factors" && method === "GET") {
      return Response.json(factors);
    }
    if (path === "/api/evermatter/cloud/exports" && method === "POST") {
      exportPosts.push({ body: body!, headers });
      if (answerExportPost) return answerExportPost(body!);
      current = packing(body!);
      return Response.json({ export: current }, { status: 201 });
    }
    unexpected.push(`${method} ${path}`);
    return Response.json(
      {
        success: false,
        error: { code: "UNEXPECTED_TEST_REQUEST", message: `unexpected ${method} ${path}` },
      },
      { status: 500 }
    );
  };
  return {
    receive,
    exportPosts,
    factorDeletes,
    codeUnlocks: () => codeUnlocks,
    unexpected,
    answerExport(answer: (body: Record<string, unknown>) => Response) {
      answerExportPost = answer;
    },
    answerFactorDelete(answer: (count: number) => Response | null) {
      answerFactorDelete = answer;
    },
    setExport(next: ExportView) {
      current = next;
    },
  };
}

/** `accountRead` holds the account route's answer, keeping Home on its loading view until then. */
export async function home(
  initialExport: ExportView,
  lock?: LockedRoutes,
  factors?: object,
  accountRead?: Promise<void>,
  options: {
    channelOn?: boolean;
    extra?: ReactNode;
    /** The connected apps; none without it. */
    apps?: object[];
    /** One page of Home; without it all three, so that a test of a state sees each of its parts. */
    page?: HomePage;
    standalone?: { url: string; page: ReactNode };
    storageOffered?: boolean;
    exportOffered?: boolean;
    libraryOffered?: boolean;
    collectionsOffered?: boolean;
    intercept?: (input: string, init?: RequestInit) => Promise<Response> | undefined;
  } = {}
) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: options.standalone?.url ?? "http://localhost/exomem/home",
  });
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
    close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
  Object.defineProperty(dom.window.document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  Object.defineProperty(dom.window.document, "fonts", {
    configurable: true,
    value: { ready: new Promise(() => {}) },
  });
  const reduceMotion = {
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  };
  class ResizeObserverDouble {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const browser = browserStorageDouble();
  const api = homeApi(initialExport, lock, factors, accountRead, options.apps);
  const requests: string[] = [];
  const receive: typeof fetch = (input, init) => {
    requests.push(String(input));
    const reply = options.intercept?.(String(input), init);
    if (reply) return reply;
    if (
      options.channelOn &&
      String(input) === "/api/evermatter/access/logout" &&
      init?.method === "POST"
    )
      return Promise.resolve(Response.json({ success: true }));
    if (
      options.channelOn &&
      String(input).startsWith("/api/evermatter/cloud/home/") &&
      init?.method === "GET"
    )
      return Promise.resolve(Response.json({}, { status: 404 }));
    return api.receive(input, init);
  };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: { userAgent: "synthetic", storage: browser.storage },
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: receive,
    MutationObserver: dom.window.MutationObserver,
    // The factor dialogs move the focus between steps, which checks for an element.
    HTMLElement: dom.window.HTMLElement,
    ResizeObserver: ResizeObserverDouble,
    matchMedia: () => reduceMotion,
    getComputedStyle: (element: Element) => dom.window.getComputedStyle(element),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => undefined,
  };
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(dom.window, "showDirectoryPicker", {
    configurable: true,
    value: async () => null,
  });
  Object.defineProperty(dom.window, "requestAnimationFrame", {
    configurable: true,
    value: () => 1,
  });
  Object.defineProperty(dom.window, "matchMedia", {
    configurable: true,
    value: () => reduceMotion,
  });
  Object.defineProperty(dom.window, "ResizeObserver", {
    configurable: true,
    value: ResizeObserverDouble,
  });
  dom.window.document.cookie = "exomem_csrf=synthetic";
  const { createRoot } = await import("react-dom/client");
  const { default: Overview } = await import("../home-overview");
  const { default: AppsPage } = await import("../home-apps");
  const { default: SettingsPage } = await import("../home-settings");
  let page = options.page;
  const root: Root = createRoot(dom.window.document.getElementById("mount")!);
  const { HomeProvider } = await import("../home-provider");
  const show = async (visible: boolean) => {
    if (options.standalone) {
      const { page } = options.standalone;
      await act(async () => root.render(visible ? page : null));
      return;
    }
    await act(async () =>
      root.render(
        <HomeProvider
          priceId={null}
          exportOffered={options.exportOffered ?? true}
          channelOn={options.channelOn ?? false}
          storageOffered={options.storageOffered}
          libraryOffered={options.libraryOffered}
          collectionsOffered={options.collectionsOffered}
          statusPageUrl="https://status.example.test"
        >
          {visible && (!page || page === "overview") && <Overview />}
          {visible && (!page || page === "apps") && <AppsPage />}
          {visible && (!page || page === "settings") && <SettingsPage />}
          {options.extra}
        </HomeProvider>
      )
    );
  };
  await show(true);
  /** Changes the page under the same frame, as a link of Home does. */
  const open = async (next: HomePage) => {
    page = next;
    await show(true);
  };
  cleanup = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  const text = () => dom.window.document.body.textContent ?? "";
  /** By its text or its name, or by one text of a row that is pressed as a whole. */
  const button = (label: string) => {
    const buttons = [...dom.window.document.querySelectorAll("button")];
    return (
      buttons.find((element) => element.textContent === label) ??
      buttons.find((element) => element.getAttribute("aria-label") === label) ??
      buttons.find((element) =>
        [...element.querySelectorAll("span")].some((part) => part.textContent === label)
      )
    );
  };
  const until = async (ready: () => unknown, what: string) => {
    for (let waited = 0; waited < 5_000; waited += 20) {
      if (ready()) return;
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    }
    assert.fail(`waited for ${what}; the page said: ${text()}`);
  };
  const click = async (label: string) => {
    await until(() => button(label), `the "${label}" button`);
    await act(async () => button(label)!.click());
  };
  /** The second press of a double click, which the browser counts in the event. */
  const pressAgain = async (label: string) => {
    const event = new dom.window.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      detail: 2,
    });
    await act(async () => void button(label)!.dispatchEvent(event));
  };
  const type = async (label: string, value: string) => {
    const field = [...dom.window.document.querySelectorAll("label")].find(
      (element) => element.textContent === label
    );
    assert.ok(field, `the "${label}" field in: ${text()}`);
    const input = dom.window.document.getElementById(field.htmlFor) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!;
    await act(async () => {
      setter.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const submit = async (label: string) => {
    await until(() => button(label), `the "${label}" submit`);
    await act(async () => {
      button(label)!
        .closest("form")
        ?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
  };
  /** Shows one of Settings' two security sections, which live in panes: one is open at a time. */
  const showSection = async (title: string) => {
    for (const pane of [...dom.window.document.querySelectorAll("dialog[open]")].filter(isSection))
      await act(async () => pane.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
    await click(title);
  };
  const replaceDialogOpen = () =>
    [...dom.window.document.querySelectorAll("dialog")].some(
      (dialog) => dialog.open && dialog.textContent?.includes("Replace your current export?")
    );
  return {
    api,
    browser,
    requests,
    show,
    open,
    dom,
    text,
    button,
    until,
    click,
    pressAgain,
    showSection,
    type,
    submit,
    replaceDialogOpen,
  };
}

export const NONE = {
  state: "none",
  pauses_assistants: true,
  new_export_format: "age-v1",
};
