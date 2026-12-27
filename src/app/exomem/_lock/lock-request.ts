import { postPrivateJson } from "@/lib/exomem-hosted/hosted-browser";

// Allow more than the database checkout limit. Deletion also waits for billing and reconciliation.
export const LOCK_REQUEST_MS = 20_000;

export async function postLockChange(
  path: string,
  body: Record<string, unknown>,
  timeout = LOCK_REQUEST_MS
) {
  const signal = AbortSignal.timeout(timeout);
  try {
    return await postPrivateJson(path, body, "POST", { signal });
  } catch (error) {
    // The JSON decoder reports an interrupted body as an invalid response.
    signal.throwIfAborted();
    throw error;
  }
}

export function lostReply(error: unknown) {
  return error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
}
