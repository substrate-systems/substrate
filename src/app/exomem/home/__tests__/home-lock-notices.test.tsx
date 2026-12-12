import assert from "node:assert/strict";
import { after, afterEach, before, mock, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";

const posts: Array<{ path: string; body: Record<string, unknown> }> = [];

before(() => {
  for (const path of [
    "../../_lock/lock.module.css",
    "../../../../components/exomem/Button.module.css",
    "../../../../components/exomem/phone.module.css",
  ])
    mock.module(path, { defaultExport: {} });
  mock.module("next/link", {
    defaultExport: ({ children, href }: { children: ReactNode; href: string }) =>
      createElement("a", { href }, children),
  });
  mock.module("@/lib/exomem-hosted/hosted-browser", {
    namedExports: {
      postPrivateJson: async (path: string, body: Record<string, unknown>) => {
        posts.push({ path, body });
        return { success: true };
      },
    },
  });
});
after(() => mock.reset());

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  posts.length = 0;
  await cleanup?.();
  cleanup = null;
});

it("shows a lock notice sentence and dismisses it through the private route", async () => {
  const dom = new JSDOM('<!doctype html><div id="mount"></div>', {
    url: "http://localhost/exomem/home",
  });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { TenantLockNoticeRows } = await import("../home-lock-notices");
  const root: Root = createRoot(dom.window.document.getElementById("mount")!);
  let dismissed: string | null = null;
  const notice = {
    noticeId: "018f2d91-7c42-7000-8000-000000000099",
    change: "wait_started" as const,
    operation: "delete" as const,
    occurredAt: "2026-10-13T09:20:00.000Z",
    retryAt: null,
  };
  await act(async () =>
    root.render(
      createElement(TenantLockNoticeRows, {
        notices: [notice],
        onDismissed: (noticeId) => {
          dismissed = noticeId;
        },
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

  assert.match(
    dom.window.document.body.textContent ?? "",
    /Someone asked to delete your locked Evermatter without an unlock secret\./
  );
  assert.match(dom.window.document.body.textContent ?? "", /13 October/);
  const button = [...dom.window.document.querySelectorAll("button")].find(
    (element) => element.textContent === "Dismiss"
  );
  assert.ok(button);
  await act(async () => button.click());
  assert.deepEqual(posts, [
    {
      path: "/api/exomem/cloud/lock/notices/dismiss",
      body: { noticeId: notice.noticeId },
    },
  ]);
  assert.equal(dismissed, notice.noticeId);
});
