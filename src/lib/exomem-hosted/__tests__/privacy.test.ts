import assert from "node:assert/strict";
import test from "node:test";
import {
  filterPostHogCapture,
  filterVercelAnalyticsEvent,
  isPrivateExomemPath,
  isSignInPath,
  privateExomemPaths,
  shouldReloadAnalyticsDocument,
  shouldMountAnalytics,
} from "../privacy";

test("private hosted pages are excluded without hiding the public Exomem page", () => {
  assert.equal(isPrivateExomemPath("https://substratesystems.io/exomem"), false);
  assert.equal(isPrivateExomemPath("/exomem/home"), true);
  assert.equal(isPrivateExomemPath("/exomem/home/memory?query=private#fragment"), true);
  assert.equal(isPrivateExomemPath("/exomem/viewer"), true);
  assert.equal(shouldMountAnalytics("/exomem/viewer"), false);
  assert.equal(isPrivateExomemPath("/exomem/invite"), true);
  assert.equal(isPrivateExomemPath("/exomem/sign-in"), true);
  assert.equal(isPrivateExomemPath("/exomem/delete/confirm"), true);
  assert.equal(isPrivateExomemPath("/exomem/homepage"), false);
  // The product site serves the app pages at its root; other root pages stay public.
  assert.equal(isPrivateExomemPath("https://evermatter.ai/home/memory?query=private"), true);
  assert.equal(isPrivateExomemPath("/account"), false);
  assert.equal(isPrivateExomemPath("/docs"), false);
  assert.equal(shouldMountAnalytics("/exomem/home"), false);
  assert.equal(shouldMountAnalytics("/exomem"), true);
  assert.equal(shouldReloadAnalyticsDocument(false, "/exomem/home"), false);
  assert.equal(shouldReloadAnalyticsDocument(true, "/exomem/home"), true);
  assert.equal(shouldReloadAnalyticsDocument(true, "/exomem"), false);
});

// Catches a rule for the sign-in page that lets another private page keep the document too.
test("only the sign-in page stays in a document that had analytics", () => {
  const atRoot = privateExomemPaths.map((path) => path.slice("/exomem".length));
  for (const path of [...privateExomemPaths, ...atRoot.filter(isPrivateExomemPath)]) {
    const stays = path === "/exomem/sign-in" || path === "/sign-in";
    for (const address of [path, `${path}/`]) {
      assert.equal(isSignInPath(address), stays, address);
      assert.equal(shouldReloadAnalyticsDocument(true, address), !stays, address);
    }
    assert.equal(shouldReloadAnalyticsDocument(true, `${path}/deeper`), true, path);
  }
});

// The router opens a page also when its address writes a letter as a code. Catches a private page that
// keeps analytics because of that, and an address with a broken code that stops the check.
test("a private page is known by its address in any spelling", () => {
  for (const address of ["/exomem/sign%2Din", "/sign%2din", "https://evermatter.ai/%73ign-in/"]) {
    assert.equal(isPrivateExomemPath(address), true, address);
    assert.equal(isSignInPath(address), true, address);
    assert.equal(shouldMountAnalytics(address), false, address);
  }
  assert.equal(isPrivateExomemPath("/exomem/%68ome/memory"), true);
  assert.equal(isPrivateExomemPath("/exomem/home/%zz"), true);
  assert.equal(isPrivateExomemPath("/exomem/%zz"), false);
});

test("Vercel and PostHog filters drop private events", () => {
  const viewerCapture = {
    event: "$autocapture",
    properties: { $current_url: "https://example.test/exomem/viewer", $el_text: "A private note" },
  };
  assert.equal(filterPostHogCapture(viewerCapture, "https://example.test/exomem/viewer"), null);
  assert.equal(filterPostHogCapture(viewerCapture, "https://example.test/"), null);
  const vercelEvent = { type: "pageview", url: "https://example.test/exomem/home" };
  assert.equal(filterVercelAnalyticsEvent(vercelEvent), null);

  const capture = {
    event: "$pageview",
    properties: { $current_url: "https://example.test/exomem/invite#secret" },
  };
  assert.equal(filterPostHogCapture(capture, "https://example.test/"), null);
  assert.equal(
    filterPostHogCapture(
      { event: "custom", properties: {} },
      "https://example.test/exomem/sign-in#secret"
    ),
    null
  );
});

test("public analytics events pass through unchanged", () => {
  const vercelEvent = { type: "pageview", url: "https://example.test/exomem" };
  assert.equal(filterVercelAnalyticsEvent(vercelEvent), vercelEvent);

  const capture = {
    event: "$pageview",
    properties: { $current_url: "https://example.test/exomem" },
  };
  assert.equal(filterPostHogCapture(capture, "https://example.test/exomem"), capture);
});

test("events from the claim page carry its route", () => {
  const page = "https://example.test/endstate/claim/made-up-token_1";
  const shown = "https://example.test/endstate/claim/[token]";
  const sentAt = new Date(0);
  const capture = {
    event: "$pageview",
    timestamp: sentAt,
    properties: {
      $current_url: `${page}?utm_source=mail#top`,
      $pathname: "/endstate/claim/made-up-token_1",
      $session_entry_url: page,
      $exception_list: [
        { value: `failed at ${page}, retry ${page}`, frames: [{ filename: page }] },
      ],
      $heatmap_data: { [page]: [{ x: 1 }] },
      count: 3,
    },
    $set_once: { $initial_current_url: page },
  };
  const before = structuredClone(capture);

  const sent = filterPostHogCapture(capture, page);
  assert.deepEqual(sent, {
    event: "$pageview",
    timestamp: sentAt,
    properties: {
      $current_url: `${shown}?utm_source=mail#top`,
      $pathname: "/endstate/claim/[token]",
      $session_entry_url: shown,
      $exception_list: [
        { value: `failed at ${shown}, retry ${shown}`, frames: [{ filename: shown }] },
      ],
      $heatmap_data: { [shown]: [{ x: 1 }] },
      count: 3,
    },
    $set_once: { $initial_current_url: shown },
  });
  assert.deepEqual(capture, before);
  // A later page still remembers where the session started.
  assert.doesNotMatch(
    JSON.stringify(filterPostHogCapture(capture, "https://example.test/")),
    /made-up-token/
  );
  assert.deepEqual(filterVercelAnalyticsEvent({ type: "pageview", url: page }), {
    type: "pageview",
    url: shown,
  });
});
