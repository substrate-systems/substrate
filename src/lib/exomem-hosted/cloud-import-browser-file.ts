import {
  encryptImportFiles,
  type EncryptedImport,
  type EncryptionProgress,
  type ImportFile,
} from "./cloud-import-browser";
import { ImportStop } from "./cloud-import-stop";

// Keeps its name from before the rename: a new name would orphan uploads still pending in this
// browser, and only DevTools shows the folder.
const ROOT = "exomem-import-uploads";
// Checks the shape of our own file names (an import UUID plus ".age"). Anything else, such as a
// browser's ".crswap" file for a write in progress, is not ours to count or remove.
const KEPT_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.age$/i;
// The same check for the person's label kept beside an import's ciphertext.
const LABEL_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.label$/i;

/** The import ID names its ciphertext, so a reload or a new tab finds the same file. */
function ciphertextName(importId: string): string {
  return `${importId}.age`;
}

function labelName(importId: string): string {
  return `${importId}.label`;
}

/** Origin-private storage exists only in secure contexts of browsers that implement it. */
function privateStorage(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

async function rootDirectory() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(ROOT, { create: true });
}

/** Each account keeps its copies in its own folder, so one account never sweeps another's. */
function accountFolderName(account: string): string {
  return `account-${account}`;
}

async function accountDirectory(account: string) {
  return (await rootDirectory()).getDirectoryHandle(accountFolderName(account), { create: true });
}

// TypeScript's DOM library types the directory iterator only with dom.asynciterable.
type Listing = { entries(): AsyncIterable<[string, FileSystemHandle]> };
function entries(directory: FileSystemDirectoryHandle) {
  return (directory as unknown as Listing).entries();
}

async function removeEntry(directory: FileSystemDirectoryHandle, name: string) {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    // The File System API's absent-entry result also means cleanup is complete.
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
}

function lockName(importId: string): string {
  return `exomem-import:${importId}`;
}

/** Runs the work while this tab alone holds the import, or refuses when another tab holds it. */
export async function holdImport<T>(importId: string, work: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function")
    return work();
  return navigator.locks.request(lockName(importId), { ifAvailable: true }, (lock) => {
    if (!lock) throw new ImportStop("OTHER_TAB");
    return work();
  });
}

/** Runs the work only while no tab holds the import; returns false when one does. */
async function whileImportFree(importId: string, work: () => Promise<boolean>): Promise<boolean> {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function")
    return work();
  return navigator.locks.request(lockName(importId), { ifAvailable: true }, (lock) =>
    lock ? work() : false
  );
}

export type StoredCiphertext = {
  ciphertext: File;
  report: EncryptedImport;
  remove: () => Promise<void>;
};

/**
 * The browser stores only ciphertext; it does not buffer the whole vault in memory. The caller
 * holds the import, so no other tab writes or removes this file meanwhile.
 */
export async function encryptImportToBrowserFile(
  account: string,
  importId: string,
  files: ImportFile[],
  recipient: string,
  signal?: AbortSignal,
  onProgress?: (value: EncryptionProgress) => void
): Promise<StoredCiphertext> {
  if (!privateStorage()) throw new ImportStop("BROWSER_UNSUPPORTED");
  const directory = await accountDirectory(account);
  const name = ciphertextName(importId);
  const remove = () => removeEntry(directory, name);
  const handle = await directory.getFileHandle(name, { create: true });
  try {
    if (typeof handle.createWritable !== "function") throw new ImportStop("BROWSER_UNSUPPORTED");
    const destination = await handle.createWritable();
    const report = await encryptImportFiles(files, recipient, destination, signal, onProgress);
    return { ciphertext: await handle.getFile(), report, remove };
  } catch (error) {
    try {
      await remove();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "The encrypted temporary file needs cleanup."
      );
    }
    throw error;
  }
}

/** This import's ciphertext from an earlier page, or null when this browser has none. */
export async function storedImportCiphertext(
  account: string,
  importId: string
): Promise<Omit<StoredCiphertext, "report"> | null> {
  if (!privateStorage()) return null;
  const directory = await accountDirectory(account);
  const name = ciphertextName(importId);
  try {
    const handle = await directory.getFileHandle(name);
    return { ciphertext: await handle.getFile(), remove: () => removeEntry(directory, name) };
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return null;
    throw error;
  }
}

/** Removes this import's copy; the caller holds the import or has checked that no tab does. */
export async function removeImportCiphertext(account: string, importId: string): Promise<void> {
  if (!privateStorage()) return;
  const directory = await accountDirectory(account);
  await removeEntry(directory, ciphertextName(importId));
  await removeEntry(directory, labelName(importId));
}

/**
 * Keeps the person's label for an import in this browser. The label is part of the archive the
 * import declared, so choosing the same files after a reload matches only with the same label.
 */
export async function keepImportLabel(
  account: string,
  importId: string,
  label: string
): Promise<void> {
  if (!privateStorage()) return;
  const directory = await accountDirectory(account);
  if (!label) return removeEntry(directory, labelName(importId));
  const writable = await (
    await directory.getFileHandle(labelName(importId), { create: true })
  ).createWritable();
  await writable.write(new TextEncoder().encode(label));
  await writable.close();
}

/** The label this browser kept for an import, or null when it kept none. */
export async function storedImportLabel(account: string, importId: string): Promise<string | null> {
  if (!privateStorage()) return null;
  try {
    const handle = await (await accountDirectory(account)).getFileHandle(labelName(importId));
    return await (await handle.getFile()).text();
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return null;
    throw error;
  }
}

/** Removes this import's copy unless another tab holds the import; false when one does. */
export async function removeFreeImportCiphertext(
  account: string,
  importId: string
): Promise<boolean> {
  return whileImportFree(importId, async () => {
    await removeImportCiphertext(account, importId);
    return true;
  });
}

/**
 * Removes this account's copies that no import can use any more. A copy goes only while no
 * tab holds its import and a fresh status read says that import no longer waits for this
 * browser's upload, because a page's own view of the open import can be stale.
 */
export async function sweepKeptCiphertext(
  account: string,
  keep: string | null,
  retired: (importId: string) => Promise<boolean>
): Promise<void> {
  if (!privateStorage()) return;
  const directory = await accountDirectory(account);
  const candidates: string[] = [];
  for await (const [name, handle] of entries(directory)) {
    const importId = (KEPT_NAME.exec(name) ?? LABEL_NAME.exec(name))?.[1];
    if (handle.kind === "file" && importId && importId !== keep && !candidates.includes(importId))
      candidates.push(importId);
  }
  for (const importId of candidates) {
    // One copy that cannot be removed now stays counted as used; the next sweep tries again.
    await whileImportFree(importId, async () => {
      if (await retired(importId)) await removeImportCiphertext(account, importId);
      return true;
    }).catch(() => false);
  }
}

type KeptCopy = { directory: FileSystemDirectoryHandle; name: string; importId: string };

/**
 * Copies outside this account's folder: other accounts' and those from before folders. With
 * LABEL_NAME, the labels kept beside them instead.
 */
async function otherCopies(account: string, names: RegExp = KEPT_NAME): Promise<KeptCopy[]> {
  const root = await rootDirectory();
  const copies: KeptCopy[] = [];
  const collect = async (directory: FileSystemDirectoryHandle) => {
    for await (const [name, handle] of entries(directory)) {
      const importId = names.exec(name)?.[1];
      if (handle.kind === "file" && importId) copies.push({ directory, name, importId });
    }
  };
  await collect(root);
  for await (const [name, handle] of entries(root)) {
    if (handle.kind === "directory" && name !== accountFolderName(account))
      await collect(handle as FileSystemDirectoryHandle);
  }
  return copies;
}

/** The files and bytes other accounts' kept copies use in this browser. */
export async function otherKeptCiphertext(
  account: string
): Promise<{ files: number; bytes: number }> {
  const total = { files: 0, bytes: 0 };
  if (!privateStorage()) return total;
  for (const { directory, name } of await otherCopies(account)) {
    try {
      total.bytes += (await (await directory.getFileHandle(name)).getFile()).size;
      total.files += 1;
    } catch (error) {
      // A copy removed since the listing no longer uses space.
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  }
  return total;
}

/**
 * Removes other accounts' kept copies and their labels on the owner's request, except those a
 * tab holds. `kept` counts the copies that stay.
 */
export async function discardOtherKeptCiphertext(account: string): Promise<{ kept: number }> {
  if (!privateStorage()) return { kept: 0 };
  const remove = ({ directory, name, importId }: KeptCopy) =>
    whileImportFree(importId, async () => {
      await removeEntry(directory, name);
      return true;
    }).catch(() => false);
  let kept = 0;
  for (const copy of await otherCopies(account)) if (!(await remove(copy))) kept += 1;
  for (const label of await otherCopies(account, LABEL_NAME)) await remove(label);
  return { kept };
}

/** What this origin may still store, as the browser estimates it; null when it cannot say. */
export async function browserStorageRoom(): Promise<{ quota: number; usage: number } | null> {
  if (typeof navigator === "undefined" || typeof navigator.storage?.estimate !== "function")
    return null;
  const { quota, usage } = await navigator.storage.estimate();
  if (typeof quota !== "number" || typeof usage !== "number") return null;
  return { quota, usage };
}

/** Asks the browser not to evict the encrypted copy under storage pressure. */
export async function keepImportCiphertext(): Promise<boolean> {
  if (typeof navigator === "undefined" || typeof navigator.storage?.persist !== "function")
    return false;
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
