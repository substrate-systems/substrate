import assert from "node:assert/strict";
import { after, afterEach, before, it, mock } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { browserStorageDouble } from "../../../../lib/exomem-hosted/__tests__/browser-import-doubles";
import {
  NO_KEYS_SIDE_RECORDS,
  verifyCeremonyProof,
} from "../../../../lib/exomem-hosted/ceremony-proof";
import type { ExomemSql } from "../../../../lib/exomem-hosted/db";
import { mintCodeWrap } from "../../_lock/codes";
import { base64url, ceremonyPublicKey, keyCheckValue, newRoot } from "../../_lock/lock-format";

// Home itself runs for real against stand-ins for the browser's private storage and the
// hosted routes it reads. Stylesheets are stood in for, since this runner loads no CSS.
before(() => {
  for (const path of [
    "../home.module.css",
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
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
});
after(() => mock.reset());

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  factorsRead = FACTORS;
});

const OWNER = {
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
  endedAt: { value: null, reason: "not_ended" },
  keptUntil: { value: null, reason: "not_ended" },
  reviewerEndsAt: { value: null, reason: "not_reviewer" },
  monthlyUpdateEmail: { enabled: false, invited: false },
};

const FACTORS = {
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

// What the factors route answers; a test that needs another sign-in state replaces it.
let factorsRead: Record<string, unknown> = FACTORS;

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

function protectedExport(state: "ready" | "expired", exportId: string): ExportView {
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
type LockedRoutes = { status: Record<string, unknown>; codeWrap: Record<string, unknown> };

function homeApi(initialExport: ExportView, lock?: LockedRoutes) {
  let current = initialExport;
  let answerExportPost: ((body: Record<string, unknown>) => Response) | null = null;
  const exportPosts: ExportPost[] = [];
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
      return Response.json({ success: true, ...lock.codeWrap });
    }
    if (path === "/api/evermatter/account" && method === "GET") {
      return Response.json({
        account: OWNER,
        billing: { source: "paddle", checkoutAvailable: true, portalAvailable: true },
      });
    }
    if (path === "/api/evermatter/apps" && method === "GET") return Response.json({ apps: [] });
    if (path === "/api/evermatter/cloud/imports" && method === "GET") {
      return Response.json({ import: null });
    }
    if (path === "/api/evermatter/account/email-change" && method === "GET") {
      return Response.json({ success: true, pending: null, receipts: null });
    }
    if (path === "/api/evermatter/access/factors" && method === "GET") {
      return Response.json(factorsRead);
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
    unexpected,
    answerExport(answer: (body: Record<string, unknown>) => Response) {
      answerExportPost = answer;
    },
    setExport(next: ExportView) {
      current = next;
    },
  };
}

async function home(initialExport: ExportView, lock?: LockedRoutes) {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/home",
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
  const api = homeApi(initialExport, lock);
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: { userAgent: "synthetic", storage: browser.storage },
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: api.receive,
    MutationObserver: dom.window.MutationObserver,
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
  const { default: HomeClient } = await import("../home-client");
  const root: Root = createRoot(dom.window.document.getElementById("mount")!);
  await act(async () =>
    root.render(
      createElement(HomeClient, {
        priceId: null,
        exportOffered: true,
        channelOn: false,
        statusPageUrl: "https://status.example.test",
      })
    )
  );
  cleanup = async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  const text = () => dom.window.document.body.textContent ?? "";
  const button = (label: string) =>
    [...dom.window.document.querySelectorAll("button")].find(
      (element) => element.textContent === label
    );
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
  const type = async (label: string, value: string) => {
    const field = [...dom.window.document.querySelectorAll("label")].find(
      (element) => element.textContent === label
    );
    assert.ok(field, `the "${label}" field in: ${text()}`);
    const input = dom.window.document.getElementById(field.htmlFor) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!;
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
  const replaceDialogOpen = () =>
    [...dom.window.document.querySelectorAll("dialog")].some(
      (dialog) => dialog.open && dialog.textContent?.includes("Replace your current export?")
    );
  return { api, browser, text, button, until, click, type, submit, replaceDialogOpen };
}

const NONE = {
  state: "none",
  pauses_assistants: true,
  new_export_format: "age-v1",
};
const PACKING_COPY =
  "Packing your notes and files… Your assistants are back in a few minutes. We’ll email you when it’s ready.";
const GENERIC_REFUSAL = "That didn’t finish. Try again in a minute.";

it("tells an owner whose only factor is a passkey, with the lock on, that losing it loses the vault", async () => {
  factorsRead = {
    ...FACTORS,
    factorsOn: true,
    lockOn: true,
    card: {
      ...FACTORS.card,
      passkeys: [
        {
          id: "credential-1",
          credentialId: "credential-1",
          name: "Laptop",
          attachment: "platform",
          transports: ["internal"],
          aaguid: "00000000-0000-0000-0000-000000000000",
          backupEligible: false,
          backedUp: false,
          userVerified: true,
          prfEnabled: "yes",
          createdAt: "2026-10-01T09:00:00Z",
          lastUsedAt: null,
          status: { state: "active" },
        },
      ],
      methods: ["passkey"],
      recommendationDismissedAt: null,
    },
  };
  const page = await home(NONE);
  await page.until(() => page.button("Add an authenticator app"), "the recommendation");
  assert.ok(
    page
      .text()
      .includes(
        "If your only sign-in factor is a passkey on one device and you lose that device, you can’t start a request without an unlock secret, and the vault is lost."
      ),
    page.text()
  );
});

it("an encrypted export starts with a fresh id and recipient, without naming a predecessor", async () => {
  const page = await home(NONE);
  await page.click("Export");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  await page.until(() => page.text().includes(PACKING_COPY), "the packing state");

  assert.equal(page.api.exportPosts.length, 1);
  const [{ body, headers }] = page.api.exportPosts;
  assert.equal(body.format, "age-v1");
  assert.match(
    String(body.export_id),
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  );
  assert.match(String(body.recipient), /^age1/);
  assert.ok(!("supersedes_export_id" in body));
  assert.equal(headers["x-evermatter-csrf"], "synthetic");
  assert.equal(page.button("Preparing…") !== undefined, true);
  assert.deepEqual(page.api.unexpected, []);
});

it("an expired protected export named by the server is superseded without asking", async () => {
  const expiredId = "00000000-0000-4000-8000-0000000000aa";
  const page = await home(protectedExport("expired", expiredId));
  await page.click("Export");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");

  assert.equal(page.replaceDialogOpen(), false);
  assert.equal(page.api.exportPosts[0].body.supersedes_export_id, expiredId);
  assert.deepEqual(page.api.unexpected, []);
});

it("a ready protected export named by the server asks before the replacement names it", async () => {
  const readyId = "00000000-0000-4000-8000-0000000000bb";
  const page = await home(protectedExport("ready", readyId));
  await page.click("Export");
  await page.until(() => page.replaceDialogOpen(), "the replace dialog");
  assert.equal(page.api.exportPosts.length, 0);

  await page.click("Replace export");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  assert.equal(page.api.exportPosts[0].body.supersedes_export_id, readyId);
  assert.deepEqual(page.api.unexpected, []);
});

it("a stale predecessor conflict refreshes Home to the export now packing, without the generic refusal", async () => {
  const staleId = "00000000-0000-4000-8000-0000000000cc";
  const packingId = "00000000-0000-4000-8000-0000000000dd";
  const page = await home(protectedExport("ready", staleId));
  page.api.answerExport(() => {
    page.api.setExport({
      state: "packing",
      export_id: packingId,
      requested_at: "2026-10-12T09:20:00Z",
      pauses_assistants: true,
      format: "age-v1",
      new_export_format: "age-v1",
      new_export_supersedes: packingId,
    });
    return Response.json(
      {
        success: false,
        error: {
          code: "EXPORT_CONFLICT",
          message: "that export id is in use",
          retryable: false,
        },
      },
      { status: 409 }
    );
  });

  await page.click("Export");
  await page.click("Replace export");
  await page.until(() => page.text().includes(PACKING_COPY), "the refreshed packing export");
  assert.equal(page.api.exportPosts.length, 1);
  assert.equal(page.api.exportPosts[0].body.supersedes_export_id, staleId);
  assert.ok(!page.text().includes(GENERIC_REFUSAL));
  assert.deepEqual(page.api.unexpected, []);
});

it("a locked cell's export posts an unlock proof that the server verifies against the posted id and recipient", async () => {
  const cellId = "abcdefghijklmn23";
  const tenantId = "44444444-4444-4444-8444-444444444444";
  const sessionId = "55555555-5555-4555-8555-555555555555";
  const root = newRoot();
  const recovery = await mintCodeWrap({
    kind: "recovery",
    root,
    cellId,
    rootKeyVersion: 1,
    tenantId,
    codeKeyVersion: 1,
  });
  const page = await home(NONE, {
    status: {
      cellId,
      tenantId,
      ceremonyKeyRegistered: true,
      enabled: true,
      enabledAt: "2026-10-01T09:00:00Z",
      rootKeyVersion: 1,
      savedCodeConfirmed: true,
      totpRequired: false,
      totpLocked: false,
      nextCodeKeyVersion: 2,
      activeCodeKeys: [],
      passwordPausedUntil: null,
      passwordFloorGuesses: 1e10,
      sessionId,
      serverNow: new Date().toISOString(),
      readAt: Date.now(),
      waitHours: 168,
      wait: null,
      wraps: [
        {
          wrapId: "00000000-0000-4000-8000-000000000001",
          method: "recovery_code",
          createdAt: "2026-10-01T09:00:00Z",
        },
      ],
    },
    codeWrap: {
      wrapId: "00000000-0000-4000-8000-000000000001",
      wrap: recovery.wrap,
      keyCheckValue: base64url(keyCheckValue(root, cellId, 1)),
      rootKeyVersion: 1,
    },
  });
  await page.click("Export");
  await page.click("Use the recovery code");
  await page.type("Recovery or contact code", recovery.code);
  await page.submit("Unlock");
  await page.until(() => page.api.exportPosts.length === 1, "the export request");
  await page.until(() => page.text().includes(PACKING_COPY), "the packing state");

  const { body } = page.api.exportPosts[0];
  assert.ok(!("totpCode" in body), "no app code when the account has no app");
  const publicKey = Buffer.from(await ceremonyPublicKey(root, cellId, 1));
  // The challenge ledger's insert answers one row: this proof is the cell's first.
  const tx: ExomemSql = async (_strings, ...values) => ({
    rows: [{ challenge_digest: values[0] }],
  });
  await verifyCeremonyProof(tx, {
    op: "exportLockedCell",
    args: {
      exportId: String(body.export_id),
      recipient: String(body.recipient),
      supersedesExportId: null,
    },
    sessionId,
    cell: cellId,
    proof: body.proof as never,
    records: {
      ...NO_KEYS_SIDE_RECORDS,
      ceremonyPublicKey: async (_tx, cell) => (cell === cellId ? publicKey : null),
    },
  });
  assert.deepEqual(page.api.unexpected, []);
});
