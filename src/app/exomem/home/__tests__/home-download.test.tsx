import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { Encrypter } from "age-encryption";
import { createBrowserExportRecipient } from "../../../../lib/exomem-hosted/cloud-export-browser";
import { browserStorageDouble } from "../../../../lib/exomem-hosted/__tests__/browser-import-doubles";
import { home, OWNER, protectedExport } from "./home-fixture";

it("Download asks for a folder before a link, reports an interrupted save and retries the same export", async () => {
  const id = crypto.randomUUID();
  const url = "https://storage.example.test/archive?versionId=original";
  const archive = new TextEncoder().encode("PK\x05\x06" + "\0".repeat(18));
  const destination = browserStorageDouble();
  const links: unknown[] = [];
  let interrupted = true;
  const page = await home(protectedExport("ready", id), undefined, undefined, undefined, {
    intercept(path, init) {
      if (path === `/api/evermatter/cloud/exports/${id}/link`) {
        links.push([init?.method, JSON.parse(String(init?.body))]);
        return Promise.resolve(
          Response.json({
            format: "age-v1",
            export_id: id,
            version_id: "original",
            url,
            ciphertext_bytes: ciphertext.length,
            ciphertext_sha256: createHash("sha256").update(ciphertext).digest("hex"),
          })
        );
      }
      if (path === url) {
        const bytes = interrupted ? ciphertext.slice(0, ciphertext.length / 2) : ciphertext.slice();
        return Promise.resolve(new Response(bytes));
      }
    },
  });
  const encrypter = new Encrypter();
  encrypter.addRecipient(await createBrowserExportRecipient(OWNER.supportReference, id));
  const ciphertext = await encrypter.encrypt(archive);
  const picks: unknown[] = [];
  Object.defineProperty(page.dom.window, "showDirectoryPicker", {
    value: async (options: unknown) => {
      picks.push(options);
      if (picks.length === 1) throw new DOMException("Cancelled", "AbortError");
      if (picks.length === 2) throw new DOMException("Permission denied", "NotAllowedError");
      return destination.storage.getDirectory();
    },
  });
  async function download() {
    await page.click("Download");
    // The browser can still be writing the ZIP when the click handler returns.
    await page.until(() => page.button("Download"), "the download to finish");
  }
  const failed = () =>
    [...document.querySelectorAll('[role="alert"]')].some(
      (node) =>
        !node.closest("[aria-hidden=true], [inert]") &&
        node.textContent?.includes("ZIP wasn’t saved")
    );
  await download();
  assert.deepEqual(picks, [{ mode: "readwrite" }]);
  assert.deepEqual(links, []);
  assert.ok(!failed());
  await download();
  assert.ok(failed());
  assert.deepEqual(links, []);
  await download();
  assert.ok(failed());
  assert.equal(destination.files().size, 0);
  interrupted = false;
  await download();
  assert.ok(!failed());
  assert.deepEqual(links, [
    ["POST", { format: "age-v1" }],
    ["POST", { format: "age-v1" }],
  ]);
  assert.deepEqual([...destination.files().keys()], [`evermatter-export-${id}.zip`]);
  const [chunks] = destination.files().values();
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(archive));
});

it("without a directory picker Download points to the CLI and requests no link", async () => {
  const page = await home(protectedExport("ready", crypto.randomUUID()));
  Reflect.deleteProperty(window, "showDirectoryPicker");
  await page.click("Download");
  assert.match(page.text(), /Evermatter CLI/);
  assert.ok(!page.requests.some((path) => path.endsWith("/link")));
  assert.equal(page.button("Download")?.getAttribute("aria-busy"), null);
});
