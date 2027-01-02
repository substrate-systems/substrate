import assert from "node:assert/strict";
import { after, before, it, mock } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { SIGN_IN_RETURN_API_COOKIE } from "@/lib/exomem-hosted/sign-in-return-cookie";

// The sign-in page's document when a download return is pending: the return lives in
// the server-scoped cookie alone, which the page never reads, so nothing the page
// renders — markup, serialized props — may carry the vault path. The client stub
// serializes every prop it is handed, the channel the leak ran through, so a threaded
// return fails here the day it returns.
const VAULT_PATH = "Family/childhood video.mov";
const DOWNLOAD = `/api/evermatter/cloud/download?path=${encodeURIComponent(VAULT_PATH)}`;

before(() => {
  mock.module("next/headers", {
    namedExports: {
      cookies: async () => ({
        get: (name: string) =>
          name === SIGN_IN_RETURN_API_COOKIE
            ? { name, value: encodeURIComponent(DOWNLOAD) }
            : undefined,
      }),
    },
  });
  mock.module("@/lib/exomem-hosted/db", {
    namedExports: { findExomemSessionByDigest: async () => null },
  });
  mock.module("@/lib/exomem-hosted/reviewer-access", {
    namedExports: { marketplaceReviewerAccessEnabled: () => false },
  });
  mock.module("@/lib/exomem-hosted/status-page-url", {
    namedExports: { statusPageUrl: () => "https://status.example.test" },
  });
  mock.module("../../_factors/availability", {
    namedExports: {
      passkeyAvailability: (onTrial = false) => ({ signIn: onTrial, here: false }),
    },
  });
  mock.module("../../(site)/sign-in/sign-in-client", {
    defaultExport: (props: Record<string, unknown>): ReactNode =>
      createElement("main", null, JSON.stringify(props)),
  });
});
after(() => mock.reset());

it("the page document carries no vault path when a download return is pending", async () => {
  const { default: SignInPage } = await import("../../(site)/sign-in/page");
  const html = renderToString(await SignInPage({ searchParams: Promise.resolve({}) }));
  assert.ok(!html.includes(VAULT_PATH), "the raw path is absent");
  assert.ok(!html.includes(encodeURIComponent(VAULT_PATH)), "the encoded path is absent");
  assert.ok(!html.includes("cloud/download"), "the download route is absent");
});

it("offers a passkey on the trial address and not on the plain one", async () => {
  const { default: SignInPage } = await import("../../(site)/sign-in/page");
  const offered = async (query: { passkey?: string }) =>
    JSON.stringify(await SignInPage({ searchParams: Promise.resolve(query) })).includes(
      '"signIn":true'
    );
  assert.equal(await offered({ passkey: "trial" }), true);
  assert.equal(await offered({}), false);
  assert.equal(await offered({ passkey: "other" }), false);
});
