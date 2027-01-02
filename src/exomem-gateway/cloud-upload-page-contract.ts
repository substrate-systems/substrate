/**
 * The answers and the token of an upload link, read from contracts/upload-page-v1.json. The cell's
 * server and its own page read the same file, so no sentence, status or time is written here.
 */
import contract from "../../contracts/upload-page-v1.json";
import { bearerValue } from "./cloud-origin";

/** A send of the file, or a read of what became of it. */
export type UploadPageRoute = "send" | "read";
type State = keyof typeof contract.states;
type Row = {
  http: number | string;
  again: boolean;
  text: string;
  on: string[];
  fields?: string[];
  header?: string;
};
type AnswerBody = { state: string; text: string; again: boolean; max_bytes?: number };

export const UPLOAD_PAGE_STATUS_PATH = contract.routes.status.path;

const PREFIX = contract.token.prefix;
const PASS_SHAPE = /^[a-z0-9]{1,320}$/;
const SECRET_SHAPE = /^[0-9a-f]{64}$/;
/** The sentence of `busy` says "in a minute". */
const BUSY_RETRY_AFTER_SECONDS = "60";

function rows(state: string, on: UploadPageRoute): Row[] {
  const all: Row[] = Object.hasOwn(contract.states, state) ? contract.states[state as State] : [];
  return all.filter((row) => row.on.includes(on));
}

/** A limit as a person reads it, rounded down, so that a file of the named size is always taken. */
export function uploadPageLimitText(bytes: number): string {
  if (bytes >= 1_000_000) return `${Math.floor(bytes / 1_000_000).toLocaleString("en")} MB`;
  if (bytes >= 1_000) return `${Math.floor(bytes / 1_000)} KB`;
  return `${bytes} bytes`;
}

/** The row's own sentence, with the limit and the reason that it names. */
function sentence(row: Row, limit: number, reason = contract.reasons.other): string {
  return row.text.replace("{limit}", uploadPageLimitText(limit)).replace("{reason}", reason);
}

function respond(body: AnswerBody, status: number, retryAfter: string | null): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  if (retryAfter !== null) headers.set("retry-after", retryAfter);
  return Response.json(body, { status, headers });
}

/** What the gateway itself says when it has no answer of a cell to give. */
export function uploadPageOwnAnswer(
  state: "ended" | "too_large" | "busy" | "unknown",
  on: UploadPageRoute
): Response {
  const [row] = rows(state, on);
  if (!row) throw new Error(`The upload page contract has no ${state} answer to a ${on}`);
  const limit = contract.gateway_max_bytes;
  const status =
    on === "send"
      ? Number(row.http)
      : state === "unknown"
        ? contract.read_http.unknown_without_an_answer
        : contract.read_http.ended;
  return respond(
    {
      state,
      text: sentence(row, limit),
      again: row.again,
      ...(row.fields?.includes("max_bytes") ? { max_bytes: limit } : {}),
    },
    status,
    row.header === "Retry-After" ? BUSY_RETRY_AFTER_SECONDS : null
  );
}

/** Whether the contract gives this HTTP status to the state. */
function statusFits(state: string, on: UploadPageRoute, status: number): boolean {
  if (on === "read") {
    const {
      ended,
      unknown_without_an_answer: nothingFound,
      every_other_state,
    } = contract.read_http;
    if (state === "ended") return status === ended;
    return status === every_other_state || (state === "unknown" && status === nothingFound);
  }
  return rows(state, on).some(({ http }) =>
    // A row without a number carries the refusal's own status.
    typeof http === "number"
      ? http === status
      : status >= 400 && status <= 599 && !contract.send_http.never.includes(status)
  );
}

/**
 * A cell's answer with the contract's fields and nothing else, or null when it breaks the contract.
 * The holder of a link may be anyone, and a cell may be hostile, so no sentence of a cell goes out:
 * its text only chooses the reason that the contract's own sentence names. A text that is not the
 * contract's changes nothing about the state, so a newer cell's wording never hides a saved file.
 */
export function uploadPageCellAnswer(
  on: UploadPageRoute,
  status: number,
  body: Uint8Array,
  retryAfter: string | null
): Response | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  const { state, text, again, max_bytes } = value as Record<string, unknown>;
  if (typeof state !== "string" || typeof text !== "string" || typeof again !== "boolean")
    return null;
  const allowed = rows(state, on);
  const row = allowed.find((each) => each.again === again) ?? allowed[0];
  if (!row || !statusFits(state, on, status)) return null;
  const given = max_bytes !== undefined;
  if (given && !(Number.isSafeInteger(max_bytes) && (max_bytes as number) > 0)) return null;
  // A sentence that names a limit gets the gateway's own when the cell gave none.
  const limit = given ? (max_bytes as number) : contract.gateway_max_bytes;
  const own =
    Object.values(contract.reasons)
      .map((reason) => sentence(row, limit, reason))
      .find((each) => each === text) ?? sentence(row, limit);
  const limited = given || row.text.includes("{limit}");
  const wait = retryAfter !== null && /^\d{1,5}$/.test(retryAfter) ? retryAfter : null;
  return respond(
    { state, text: own, again: row.again, ...(limited ? { max_bytes: limit } : {}) },
    status,
    row.header === "Retry-After" ? (wait ?? BUSY_RETRY_AFTER_SECONDS) : null
  );
}

/** The bearer when its prefix says that it is an upload link's token, in a good shape or not. */
export function uploadPageTokenIn(authorization: string | null): string | null {
  const value = bearerValue(authorization);
  return value?.startsWith(PREFIX) ? value : null;
}

/** The pass of a link's token, and the token that the cell gets, which never holds the pass. */
export function splitUploadPageToken(token: string): { pass: string; cellToken: string } | null {
  if (!token.startsWith(PREFIX)) return null;
  const [pass, secret, ...rest] = token.slice(PREFIX.length).split(".");
  if (rest.length || !PASS_SHAPE.test(pass) || !SECRET_SHAPE.test(secret ?? "")) return null;
  return { pass, cellToken: PREFIX + secret };
}
