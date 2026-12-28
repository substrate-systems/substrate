/**
 * Home's ListenBrainz connection (`connect-listenbrainz-on-cloud`, D1 and D3), and the address
 * where the artifact broker asks about a connection (D2).
 *
 * The person's token is in this process for one request: it goes to ListenBrainz in a header and
 * nowhere else. The account name comes only from ListenBrainz's answer, never from the browser.
 */
import { z } from "zod";
import { CONTACT } from "../exomem/contact";
import {
  SOURCE_TOKEN_MAX_LENGTH,
  type SourceConnectionBlocked,
  type SourceConnectionOutcome,
  type SourceConnectionView,
} from "../exomem/cloud-source-connection-contract";
import { sourceConnectionsOffered } from "./cloud-config";
import {
  cloudHomeChannelEnabled,
  errorResponse,
  respond,
  startSourceRefresh,
  type CloudHomeDependencies,
} from "./cloud-home-mcp";
import { executeExomemSql } from "./db";
import { ExomemHostedError, exomemErrors } from "./errors";
import { readBoundedJsonRequest } from "./http";
import { clientNetworkKey } from "./oauth-http";
import { clientAddressKey, EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";
import { SensitiveSecret } from "./security";
import {
  resolveExomemSession,
  validateMutationRequest,
  type ExomemSessionContext,
} from "./sessions";
import {
  connectSource,
  discardSourceConnection,
  endSourceConnection,
  findSourceConnection,
  openSourceConnection,
} from "./source-connections";

const VALIDATE_TOKEN_URL = "https://api.listenbrainz.org/1/validate-token";
// The API asks each application to name itself, its version and a contact address.
const USER_AGENT = `Evermatter-Home/1 (${CONTACT.name}@${CONTACT.host})`;
const PROVIDER_TIMEOUT_MS = 8_000;
const MAX_PROVIDER_ANSWER_BYTES = 16 * 1024;
const EXPIRES_SOON_MS = 30 * 24 * 60 * 60 * 1000;
/** The refusals that last until somebody does something. The cell stored nothing. */
const CANNOT_START = {
  /** The vault still keeps its collections as files. */
  CONNECTED_SOURCE_NEEDS_STORE: "after_move",
  /** A collection of the person's own, kept as files, has the title that the plays need. */
  CONNECTED_SOURCE_TITLE_TAKEN: "title_taken",
  /** The collection with that title has other fields, another key or an import of its own: a new name helps, too. */
  CONNECTED_SOURCE_FIELDS_MISSING: "title_taken",
  CONNECTED_SOURCE_FIELDS_MISMATCH: "title_taken",
  CONNECTED_SOURCE_IMPORT_TAKEN: "title_taken",
  /** More than one collection has that title. */
  COLLECTION_AMBIGUOUS: "title_twice",
  /** The vault's plays belong to another account. */
  CONNECTED_SOURCE_ACCOUNT_CHANGED: "other_account",
  /** The platform has not turned the source on for this cell. */
  CONNECTED_SOURCE_OFF: "not_available",
} as const satisfies Record<string, SourceConnectionBlocked>;

type SourceStart = Awaited<ReturnType<typeof startSourceRefresh>>;

/** The platform turned the source off, for this cell or for all: the one refusal that clears without the person. */
const SOURCE_OFF = "CONNECTED_SOURCE_OFF";

/**
 * The reason that a refusal gives when it leaves no connection, or null for a code that is not in
 * the list. Such a refusal can pass, as a busy store does, so it never ends a connection.
 */
function blockedBy(code: string): { state: SourceConnectionBlocked } | null {
  return Object.hasOwn(CANNOT_START, code)
    ? { state: CANNOT_START[code as keyof typeof CANNOT_START] }
    : null;
}

function connectedOutcome(
  connection: SourceConnectionView,
  start: Exclude<SourceStart, { kind: "refused" }> | { kind: "off" }
): SourceConnectionOutcome {
  return { state: "connected", connection, fetch: start.kind };
}

/** A header value that a token can be: visible ASCII without a space. */
const TOKEN_SHAPE = /^[\x21-\x7e]+$/;
/** The rule the cell has for an account name: one line, no outer space, at most 256 bytes. */
const AccountName = z
  .string()
  .min(1)
  .refine(
    (name) =>
      name.trim() === name &&
      !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) &&
      Buffer.byteLength(name, "utf8") <= 256
  );
const ValidateTokenAnswer = z.union([
  z.object({ valid: z.literal(true), user_name: AccountName }),
  z.object({ valid: z.literal(false) }),
]);

const Change = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("connect"),
    token: z.string().max(SOURCE_TOKEN_MAX_LENGTH),
    // The question that the person answered with yes, as the server named it.
    confirm: z.string().max(64).optional(),
  }),
  z.strictObject({ action: z.literal("start") }),
  z.strictObject({ action: z.literal("disconnect") }),
]);
const LookupBody = z.strictObject({ connection: z.string().max(256) });

export type SourceConnectionDependencies = CloudHomeDependencies & {
  /** The HTTP boundary to ListenBrainz; tests answer here and never reach it. */
  fetchProvider?: typeof fetch;
};

type AccountCheck =
  | { kind: "account"; account: string }
  | { kind: "refused" }
  | { kind: "no_answer" };

/** Asks ListenBrainz once whose token this is. Neither the token nor the answer is logged. */
async function checkToken(
  token: SensitiveSecret,
  fetchProvider: typeof fetch
): Promise<AccountCheck> {
  const noAnswer = (reason: string): AccountCheck => {
    console.warn({ event: "exomem_source_token_check_unanswered", reason });
    return { kind: "no_answer" };
  };
  let response: Response;
  try {
    response = await fetchProvider(VALIDATE_TOKEN_URL, {
      headers: {
        authorization: `Token ${token.reveal()}`,
        accept: "application/json",
        "user-agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      // The token goes to this address and nowhere a redirect points.
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    return noAnswer("transport");
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "refused" };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return noAnswer(`http_${response.status}`);
  }
  let body: unknown;
  try {
    body = await readBoundedJsonRequest(response, MAX_PROVIDER_ANSWER_BYTES);
  } catch {
    return noAnswer("body");
  }
  const answer = ValidateTokenAnswer.safeParse(body);
  if (!answer.success) return noAnswer("shape");
  return answer.data.valid
    ? { kind: "account", account: answer.data.user_name }
    : { kind: "refused" };
}

/** Whether Home offers a service to this person: its setting, `names`, says so for their cell. */
export async function offered(
  session: ExomemSessionContext,
  dependencies: CloudHomeDependencies,
  names: typeof sourceConnectionsOffered = sourceConnectionsOffered
): Promise<boolean> {
  if (session.reviewerCredentialId || !cloudHomeChannelEnabled(dependencies.env)) return false;
  const { rows } = await executeExomemSql`
    /* exomem-cloud:source-connection-cell */
    SELECT exomem_cloud_active_cell_id(${session.tenantId}::uuid) AS cell_id
  `;
  const cellId = (rows[0] as { cell_id: string | null } | undefined)?.cell_id;
  return Boolean(cellId) && names(cellId!, dependencies.env);
}

export const notOffered = () =>
  new ExomemHostedError({ code: "NOT_FOUND", status: 404, message: "not found" });

function connectedView(account: string, expiresAt: Date, isOffered: boolean): SourceConnectionView {
  return {
    state: "connected",
    account,
    expiresAt: expiresAt.toISOString(),
    expiresSoon: expiresAt.getTime() - Date.now() <= EXPIRES_SOON_MS,
    offered: isOffered,
  };
}

async function readView(tenantId: string, isOffered: boolean): Promise<SourceConnectionView> {
  const open = await openSourceConnection(tenantId);
  if (!open) return { state: "not_connected" };
  if (open.expired) return { state: "expired", account: open.account };
  return connectedView(open.account, open.expiresAt, isOffered);
}

async function connect(
  session: ExomemSessionContext,
  typed: string,
  confirm: string | undefined,
  dependencies: SourceConnectionDependencies
): Promise<SourceConnectionOutcome> {
  const trimmed = typed.trim();
  // Such a text cannot be a token, or even a header, so ListenBrainz is not asked.
  if (!TOKEN_SHAPE.test(trimmed)) return { state: "token_refused" };
  if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.ownerSourceTokenCheck, session.tenantId))) {
    throw exomemErrors.rateLimited();
  }
  const check = await checkToken(new SensitiveSecret(trimmed), dependencies.fetchProvider ?? fetch);
  if (check.kind === "refused") return { state: "token_refused" };
  if (check.kind === "no_answer") return { state: "no_answer" };
  const made = await connectSource(session, check.account, confirm);
  if (made.kind === "account_closed") throw exomemErrors.entitlementDenied();
  if (made.kind === "question") {
    return {
      state: "question",
      account: check.account,
      previousAccount: made.previousAccount,
      question: made.question,
    };
  }
  const start = await startSourceRefresh(session, dependencies);
  const connection = connectedView(check.account, made.expiresAt, true);
  if (start.kind === "refused") {
    if (made.renewed && start.code === SOURCE_OFF) {
      return connectedOutcome(connection, { kind: "off" });
    }
    const blocked = blockedBy(start.code);
    if (!blocked) return connectedOutcome(connection, { kind: "not_started" });
    if (made.renewed) await endSourceConnection(session.tenantId);
    else await discardSourceConnection(session.tenantId, made.id);
    return blocked;
  }
  return connectedOutcome(connection, start);
}

async function startAgain(
  session: ExomemSessionContext,
  dependencies: SourceConnectionDependencies
): Promise<SourceConnectionOutcome> {
  if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.ownerSourceStart, session.tenantId))) {
    throw exomemErrors.rateLimited();
  }
  const connection = await readView(session.tenantId, true);
  if (connection.state !== "connected") return { state: "not_connected" };
  const start = await startSourceRefresh(session, dependencies);
  if (start.kind === "refused") {
    if (start.code === SOURCE_OFF) return connectedOutcome(connection, { kind: "off" });
    const blocked = blockedBy(start.code);
    if (!blocked) return connectedOutcome(connection, { kind: "not_started" });
    await endSourceConnection(session.tenantId);
    return blocked;
  }
  return connectedOutcome(connection, start);
}

/** `GET` and `POST /api/exomem/cloud/home/source-connection`. */
export async function handleHomeSourceConnectionRequest(
  request: Request,
  dependencies: SourceConnectionDependencies = {}
): Promise<Response> {
  try {
    const session = await resolveExomemSession(request);
    if (request.method === "GET") {
      const isOffered = await offered(session, dependencies);
      const view = await readView(session.tenantId, isOffered);
      // A person whose cell the setting no longer names can still end a live connection.
      if (!isOffered && view.state !== "connected") throw notOffered();
      return respond(view);
    }
    validateMutationRequest(request, session);
    if (session.reviewerCredentialId) throw exomemErrors.entitlementDenied();
    const parsed = Change.safeParse(await readBoundedJsonRequest(request, 4 * 1024));
    if (!parsed.success) throw exomemErrors.invalidRequest();
    const change = parsed.data;
    if (change.action === "disconnect") {
      // Neither the setting nor the cell can keep a person from ending a connection.
      await endSourceConnection(session.tenantId);
      return respond({ state: "not_connected" } satisfies SourceConnectionOutcome);
    }
    if (!(await offered(session, dependencies))) throw notOffered();
    return respond(
      change.action === "connect"
        ? await connect(session, change.token, change.confirm, dependencies)
        : await startAgain(session, dependencies)
    );
  } catch (error) {
    return errorResponse(error);
  }
}

/**
 * `POST /api/exomem/cloud/source-connections/lookup`: the broker's question about a connection
 * (`contracts/cloud-source-connection-v1.json`). The identifier is the only credential. "Not live"
 * is said only when the database said so; every other failure is another status.
 */
export async function handleSourceConnectionLookupRequest(request: Request): Promise<Response> {
  try {
    const parsed = LookupBody.safeParse(await readBoundedJsonRequest(request, 1024));
    if (!parsed.success) throw exomemErrors.invalidRequest();
    const connection = await findSourceConnection(parsed.data.connection);
    if (!connection) {
      // Only a miss counts, so the broker's questions about live connections are never limited.
      const network = clientNetworkKey(clientAddressKey(request) ?? "unavailable");
      if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.sourceConnectionMissNetwork, network))) {
        throw exomemErrors.rateLimited();
      }
      return respond({ live: false });
    }
    if (!connection.cellId) {
      // The person has a connection and no cell right now, as in a move: this can pass.
      throw new ExomemHostedError({
        code: "SOURCE_CONNECTION_NO_CELL",
        status: 503,
        message: "no cell serves this connection now",
        retryable: true,
      });
    }
    return respond({
      live: true,
      provider: connection.provider,
      account: connection.account,
      earlier_account: connection.earlierAccount,
      cell: connection.cellId,
      expires_at: connection.expiresAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
