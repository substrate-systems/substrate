import { postPrivateJson, serverRefused } from "@/lib/exomem-hosted/hosted-browser";

// Allow more than the database checkout limit. Deletion also waits for billing and reconciliation.
export const LOCK_REQUEST_MS = 20_000;

/** Sends a change of the lock or a deletion. Only a refusal settles it: a server fault or a reply
 * that can't be read is thrown as a lost reply, because the change may have been saved. */
export async function postLockChange(
  path: string,
  body: Record<string, unknown>,
  timeout = LOCK_REQUEST_MS
) {
  try {
    return await postPrivateJson(path, body, "POST", { signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    if (serverRefused(error)) throw error;
    throw new TypeError("No complete answer", { cause: error });
  }
}

export function lostReply(error: unknown) {
  return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
}
