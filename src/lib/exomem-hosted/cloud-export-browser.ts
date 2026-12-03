import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Decrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import type { CloudProtectedExportLink } from "../exomem/cloud-export-contract";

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

/** Use private browser staging until both the archive and its ciphertext have verified. */
export async function saveBrowserExport(
  destination: FileSystemDirectoryHandle,
  identity: string,
  link: CloudProtectedExportLink
): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const staging = await root.getDirectoryHandle("exomem-export-downloads", { create: true });
  const name = crypto.randomUUID();
  try {
    const temporary = await staging.getFileHandle(name, { create: true });
    await downloadVerifiedFile(temporary, identity, link);
    const verified = await temporary.getFile();
    const file = await destination.getFileHandle(`exomem-export-${link.export_id}.zip`, {
      create: true,
    });
    await verified.stream().pipeTo(await file.createWritable());
  } finally {
    await staging.removeEntry(name).catch(() => undefined);
  }
}

/** Close the private staging file only when age and the ciphertext digest agree. */
async function downloadVerifiedFile(
  file: FileSystemFileHandle,
  identity: string,
  link: CloudProtectedExportLink
): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("The export transfer timed out."));
  let deadline = setTimeout(abort, STORAGE_IDLE_MS);
  let writable: FileSystemWritableFileStream | undefined;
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
    let verified = false;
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
          verified = true;
        },
      })
    );
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity);
    writable = await file.createWritable();
    const plaintext = await decrypter.decrypt(checked);
    await plaintext.pipeTo(writable, { preventClose: true, signal: controller.signal });
    if (!verified) throw new Error("The export ended before verification.");
    await writable.close();
  } catch (error) {
    controller.abort();
    await writable?.abort().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}
