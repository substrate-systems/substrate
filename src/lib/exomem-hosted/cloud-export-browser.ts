import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Decrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import type { CloudProtectedExportLink } from "../exomem/cloud-export-contract";

// Keeps its name from before the rename: a new name would lose the keys of pending exports, which
// could then never be decrypted, and only DevTools shows the folder.
const ROOT = "exomem-export-identities";
const STORAGE_IDLE_MS = 60_000;

async function identityDirectory(account: string, create: boolean) {
  const root = await navigator.storage.getDirectory();
  const exports = await root.getDirectoryHandle(ROOT, { create });
  return exports.getDirectoryHandle(encodeURIComponent(account), { create });
}

export async function readBrowserExportIdentity(
  account: string,
  exportId: string
): Promise<string | null> {
  try {
    const file = await (await identityDirectory(account, false)).getFileHandle(exportId);
    return (await file.getFile()).text();
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return null;
    throw error;
  }
}

/** Keep the key in this browser before returning the recipient for the owner request. */
export async function createBrowserExportRecipient(
  account: string,
  exportId: string
): Promise<string> {
  const identity = await generateX25519Identity();
  const directory = await identityDirectory(account, true);
  const file = await directory.getFileHandle(exportId, { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write(identity);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
  return identityToRecipient(identity);
}

type ChooseExportDirectory = (options: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;

type ExportBrowser = Window & { showDirectoryPicker?: ChooseExportDirectory };

export function browserSupportsEncryptedExports(): boolean {
  return (
    typeof navigator.storage?.getDirectory === "function" &&
    typeof (window as ExportBrowser).showDirectoryPicker === "function"
  );
}

export async function chooseBrowserExportDirectory(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const browser = window as ExportBrowser;
    return (await browser.showDirectoryPicker?.({ mode: "readwrite" })) ?? null;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

/** Keep only ciphertext in browser staging. The destination commits when age finishes. */
export async function saveBrowserExport(
  destination: FileSystemDirectoryHandle,
  identity: string,
  link: CloudProtectedExportLink
): Promise<void> {
  const root = await navigator.storage.getDirectory();
  // Keeps its name from before the rename, as ROOT does; only DevTools shows the folder.
  const staging = await root.getDirectoryHandle("exomem-export-downloads", { create: true });
  const name = crypto.randomUUID();
  try {
    const temporary = await staging.getFileHandle(name, { create: true });
    await downloadVerifiedCiphertext(temporary, link);
    const verified = await temporary.getFile();
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity);
    const plaintext = await decrypter.decrypt(verified.stream());
    try {
      const file = await destination.getFileHandle(`evermatter-export-${link.export_id}.zip`, {
        create: true,
      });
      await plaintext.pipeTo(await file.createWritable());
    } catch (error) {
      await plaintext.cancel().catch(() => undefined);
      throw error;
    }
  } finally {
    await staging.removeEntry(name).catch(() => undefined);
  }
}

/** Close the staging file only when it matches the independent receipt. */
async function downloadVerifiedCiphertext(
  file: FileSystemFileHandle,
  link: CloudProtectedExportLink
): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("The export transfer timed out."));
  let deadline = setTimeout(abort, STORAGE_IDLE_MS);
  try {
    const response = await fetch(link.url, {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (response.status !== 200 || !response.body) throw new Error("The export is unavailable.");

    const digest = sha256.create();
    let bytes = 0;
    const checked = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          clearTimeout(deadline);
          deadline = setTimeout(abort, STORAGE_IDLE_MS);
          bytes += chunk.byteLength;
          if (bytes > link.ciphertext_bytes) throw new Error("The export size differs.");
          digest.update(chunk);
          output.enqueue(chunk);
        },
        flush() {
          if (
            bytes !== link.ciphertext_bytes ||
            bytesToHex(digest.digest()) !== link.ciphertext_sha256.toLowerCase()
          ) {
            throw new Error("The export did not verify.");
          }
        },
      })
    );
    await checked.pipeTo(await file.createWritable(), { signal: controller.signal });
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}
