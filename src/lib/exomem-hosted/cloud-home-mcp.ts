/**
 * Home's channel to the owner's cell (`launch-exomem-cloud-web`, task 5.2).
 *
 * Home reads and sets levels and reads recent activity through the cell's own
 * `/mcp`, behind the public gateway. For each call the web server mints an
 * access token for the first-party Home client, bound to the session's tenant,
 * valid for 120 seconds. The token stays in this process's memory and is never
 * logged. The gateway's own lookup re-checks revocation, account blocks and
 * deletion when the token arrives (`findCloudOAuthAccessToken`).
 *
 * Home calls only the cell's public tools: `memory_settings`, the `read_instructions` activity and
 * `whats_new` sections, and one import's filing through `inspect_memory`
 * `imports.status` and `manage_memory` `imports.file`. Home saves pasted text
 * through `save_source`. A cell refuses a name it does not list.
 * The viewer reuses the same transport for three fixed read operations.
 * Browser callers never choose a tool, tenant, gateway or cell.
 */

import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createParser } from "eventsource-parser";
import { z } from "zod";
import {
  filingRecord,
  filingStatusCall,
  filingWakeCall,
  type FilingView,
} from "../exomem/cloud-filing-contract";
import {
  HOME_PASTE_MAX_BYTES,
  homePasteInputIssue,
  HomePasteWarnings,
  type HomePasteOutcome,
} from "../exomem/cloud-home-paste-contract";
import { loadExomemCloudResource, type EnvironmentSource } from "./cloud-config";
import {
  isReleaseVersion,
  readWhatsNewAnchors,
  recordWhatsNewDismissal,
  selectWhatsNew,
  type WhatsNewRelease,
} from "./cloud-home-whats-new";
import { homePasteMarkup } from "./cloud-home-paste-markup";
import {
  assertPrincipalOwnsCloudCell,
  CloudPrincipalHasNoCellError,
  REQUIRED_CLOUD_SCOPES,
} from "./cloud-oauth";
import { SOURCE_PROVIDER } from "./source-connections";
import { tenantLockEnabled } from "./tenant-lock-switch";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { ERROR_CODE_FORMAT } from "./error-code-format";
import { ExomemHostedError, exomemErrors, safeErrorResponse } from "./errors";
import { readBoundedBytes, readBoundedJsonRequest } from "./http";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "./rate-limit";
import { digestSecret, generateExternalToken, SensitiveSecret } from "./security";
import {
  resolveExomemSession,
  validateMutationRequest,
  type ExomemSessionContext,
} from "./sessions";

const CLOUD_HOME_TOKEN_TTL_SECONDS = 120;
const CELL_CALL_TIMEOUT_MS = 5_000;
// About three seconds in all, which outlasts the few reads that Home sends together.
const TURN_WAITS_MS = [200, 300, 400, 500, 600, 700];
// A Source save answers after its files commit, which takes longer than a read on a large vault.
// Only the paste save waits this long; a slower answer is still "unknown" and is never retried.
const CELL_SAVE_TIMEOUT_MS = 15_000;
const MAX_CELL_ANSWER_BYTES = 256 * 1024;
type CallLimits = { timeoutMs: number; maxBytes?: number };
/** A person waits for a list or a search of their own memory, and a large one takes longer. */
export const LIBRARY_LIMITS: CallLimits = { timeoutMs: 12_000, maxBytes: 1024 * 1024 };
// MCP 2026-07-28 carries the protocol metadata in each request, so a stateless
// call needs no `initialize` round trip first.
const MCP_PROTOCOL_VERSION = "2026-07-28";
const HOME_CLIENT_INFO = { name: "exomem-cloud-home", version: "1" };
// D2's Cloud scope pair: the gateway refuses a token without both.
const HOME_SCOPES = [...REQUIRED_CLOUD_SCOPES];

// The cell's closed enums for the involvement setting of `memory_settings`.
const Level = z.enum(["off", "light", "balanced", "maximal"]);
const Context = z.enum(["coding", "conversation"]);
// `value` is the level of the context that `applies`; `other_context` holds the levels of the others.
const InvolvementSetting = z.object({
  name: z.literal("involvement"),
  value: Level,
  applies: Context,
  other_context: z.partialRecord(Context, Level),
});
const MemorySettingsAnswer = z.object({ settings: z.array(z.unknown()) });
const Levels = z.object({ coding: Level, conversation: Level });
type Levels = z.infer<typeof Levels>;

/**
 * The client families an activity event can name. This is the cell's closed
 * set, from src/exomem/privacy_log.py: the activity ledger labels each client
 * name with `client_family`, the same labels that `log_client_label` writes
 * under content-private logging, and none when the name is empty. Home
 * imports its type, `ActivityClientFamily`, to label events.
 */
const ACTIVITY_CLIENT_FAMILIES = ["claude-ai", "chatgpt", "codex", "claude-code", "other"] as const;
export type ActivityClientFamily = (typeof ACTIVITY_CLIENT_FAMILIES)[number];

const Timestamp = z.iso.datetime({ offset: true });
const ActivityPayload = z.object({
  since: Timestamp,
  as_of: Timestamp,
  note_count: z.number().int().nonnegative().nullable(),
  events: z
    .array(
      z.object({
        // Older cells and malformed actor metadata remain unknown; no name-based join.
        app_id: z.uuid().nullable().optional().catch(null),
        // Any other value could be text from the cell, so it reaches Home as
        // an unknown client, never as itself.
        client: z.enum(ACTIVITY_CLIENT_FAMILIES).nullable().catch(null),
        action: z.enum(["recalled", "saved"]),
        items: z.number().int().nonnegative().nullable(),
        at: Timestamp,
      })
    )
    .max(20),
});
// A `read_instructions` section nests its block under the section's own name; the
// contract states the bare payload. Both carry the same fields.
const ActivityAnswer = z.union([z.object({ activity: ActivityPayload }), ActivityPayload]);

// One titled note. A cell lists each release's sentences in `notes`; a newer one adds
// `items`, the same notes with a short title each. Home reads `items` when present.
const WhatsNewItem = z
  // `group` says what the change is about. An older image has none, and a newer one may name a group
  // that Home does not know; neither may cost the owner the notes.
  .object({
    title: z.string().nullable(),
    text: z.string(),
    group: z.string().nullish().catch(null),
  })
  .transform(({ title, text, group }) => ({
    title: title?.trim() ? title : null,
    text,
    ...(group && { group }),
  }));

// The cell's release notes: the running version and the newest 20 releases that
// have notes, newest first. The strings are text for a person; Home renders them
// as text only.
const WhatsNewPayload = z.object({
  version: z.string(),
  releases: z
    .array(
      z
        .object({
          version: z.string(),
          released_on: z.iso.date(),
          notes: z.array(z.string()),
          items: z.array(WhatsNewItem).optional(),
        })
        .transform(({ notes, items, ...release }) => ({
          ...release,
          notes: items ?? notes.map((text) => ({ title: null, text })),
        }))
    )
    .max(20),
});
const WhatsNewAnswer = z.object({ whats_new: WhatsNewPayload });

const JsonRpcAnswer = z.union([
  z.object({
    jsonrpc: z.literal("2.0"),
    id: z.string(),
    result: z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }),
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number(), z.null()]),
    error: z.object({ code: z.number().int() }),
  }),
]);
// The cell's structured refusal: a successful tool call whose payload says no.
// A public tool answers a refusal as `{error: {code}}`; an older cell also sent `success: false`.
const CellRefusal = z.object({
  success: z.literal(false).optional(),
  error: z.object({ code: z.string() }),
});

export type CloudHomeLevel = z.infer<typeof Level>;
export type CloudHomeContext = z.infer<typeof Context>;
export type CloudHomeUnavailableReason =
  | "CELL_STOPPED"
  | "CELL_NOT_READY"
  | "CELL_UNREACHABLE"
  | "CELL_OUTDATED"
  // An operator disabled the first-party Home client (runbook), so no token is minted.
  | "HOME_CLIENT_DISABLED"
  // An OAuth block or a deletion began during the call, so no token is minted.
  | "ACCOUNT_ACCESS_CLOSED";
export type CloudHomeUnavailable = { state: "unavailable"; reason: CloudHomeUnavailableReason };
export type CloudHomeLiveLevels = {
  state: "live";
  revision: string;
  writable: boolean;
  locked_by: null | "read_only";
  levels: Record<CloudHomeContext, { level: CloudHomeLevel }>;
};
export type CloudHomeLevelsView = CloudHomeLiveLevels | CloudHomeUnavailable;
export type CloudHomeActivityView =
  | ({
      state: "live";
      /** The memory also lists what the owner read in Home, and the events here leave that out. */
      home_reads?: true;
    } & z.infer<typeof ActivityPayload>)
  | CloudHomeUnavailable;
/** The releases the owner has not dismissed, newest first; none when nothing qualifies. */
export type CloudHomeWhatsNewView =
  | { state: "live"; version: string; releases: WhatsNewRelease[] }
  | CloudHomeUnavailable;

/** The levels refusals the cell reports and Home answers with 409. */
const LEVEL_REFUSALS = new Set([
  "PREFERENCE_CONFLICT",
  "CLOUD_CELL_READ_ONLY",
  "CLOUD_CELL_REKEYING",
  "PREFERENCE_OPERATOR_OVERRIDE",
] as const);
type LevelRefusal = typeof LEVEL_REFUSALS extends Set<infer Code> ? Code : never;

export type CloudHomeLevelWrite =
  | { kind: "written"; view: CloudHomeLiveLevels }
  | { kind: "refused"; code: LevelRefusal; current: CloudHomeLevelsView }
  | { kind: "unavailable"; view: CloudHomeUnavailable };

export type CloudHomePrincipal = Pick<
  ExomemSessionContext,
  "userId" | "tenantId" | "reviewerCredentialId"
>;

export type CloudHomeDependencies = {
  /** The HTTP boundary to the gateway; tests substitute the cell's answer here. */
  fetchCell?: typeof fetch;
  env?: EnvironmentSource;
};

type BootstrapSection = "activity" | "whats_new";

type HomeToolCall =
  | {
      name: "memory_settings";
      arguments:
        | Record<string, never>
        | { change: { involvement: CloudHomeLevel }; context: CloudHomeContext }
        | { reset: ["involvement"]; context: CloudHomeContext };
    }
  | {
      name: "manage_memory";
      arguments: {
        operation: "records.refresh_source";
        arguments: { connection: { provider: typeof SOURCE_PROVIDER }; schedule: object };
      };
    }
  | { name: "read_instructions"; arguments: { profile: "compact"; section: BootstrapSection } }
  | ReturnType<typeof filingStatusCall>
  | ReturnType<typeof filingWakeCall>
  | {
      name: "save_source";
      arguments: {
        title: string;
        content: string;
        source_kind: "pasted-text";
        detail: "full";
        options: { slug: string };
      };
    };

/** The filters that Library's views stand for (cloud-library.ts). */
export type LibraryFilters = {
  types?: string[];
  tags?: string[];
  file_types?: string[];
  projects?: string[];
  filters?: Record<string, unknown>;
};

export type CollectionFilter = { column: string; op: string; value?: unknown };

// The tools that a memory server lists, with fixed arguments. It refuses every other name.
export type CloudViewerToolCall =
  | {
      name: "inspect_memory";
      arguments:
        | { operation: "graph.map"; arguments: { max_nodes: 200; max_edges: 400 } }
        | {
            operation: "schema.inspect";
            arguments: { subject: "note-types" | "entity-types"; limit: 64 };
          }
        | { operation: "records.describe"; arguments: { collection: string } };
    }
  | {
      name: "query_records" | "query_plan_items";
      arguments: {
        collection?: string;
        limit?: number;
        filters?: CollectionFilter[];
        sort_by?: string;
        descending?: boolean;
        more?: string;
        options?: Record<string, unknown>;
      };
    }
  | {
      name: "search_memory";
      arguments: LibraryFilters & {
        query: string;
        limit: 20 | 25 | 100;
        detail: "compact" | "full";
        deep: false;
        more?: string;
        options: { graph_enrich: false };
      };
    }
  | {
      name: "read_page";
      arguments:
        | { page: string; part: "text"; options: { include_raw: false } }
        | { page: "evermatter://map" | `evermatter://map/topic/${string}`; more?: string };
    };

export type CellAnswer =
  | { kind: "result"; value: unknown }
  | { kind: "refused"; code: string }
  | { kind: "unavailable"; view: CloudHomeUnavailable };

export type ServingCell = {
  state: "serving";
  cellId: string;
  desiredState: "running" | "read_only";
  rekeyNewCellId: string | null;
  rekeyRetryAt: Date | null;
};

/** Release flag: off until the cell rollout that answers these calls is done. */
export function cloudHomeChannelEnabled(env: EnvironmentSource = process.env): boolean {
  return env.EXOMEM_CLOUD_HOME_CHANNEL_ENABLED?.trim().toLowerCase() === "true";
}

function unavailable(reason: CloudHomeUnavailableReason): CloudHomeUnavailable {
  return { state: "unavailable", reason };
}

function logUnavailable(
  tool: HomeToolCall["name"] | CloudViewerToolCall["name"],
  reason: string,
  detail?: string
): void {
  console.warn({ event: "exomem_cloud_home_call_unavailable", tool, reason, detail });
}

/**
 * The cell state Home may call, from the database only. A stopped or
 * not-ready cell answers no request, so this saves the mint and the network.
 */
export async function servingCell(
  principal: CloudHomePrincipal
): Promise<ServingCell | CloudHomeUnavailable> {
  const { rows } = await executeExomemSql`
    /* exomem-cloud:home-serving-cell */
    SELECT cell.cell_id, cell.desired_state, cell.ready, cell.rekey_new_cell_id, cell.rekey_retry_at
    FROM exomem_cloud_cells AS cell
    JOIN exomem_tenants AS tenant ON tenant.id = cell.tenant_id
    WHERE cell.cell_id = exomem_cloud_active_cell_id(${principal.tenantId}::uuid)
      AND tenant.owner_user_id = ${principal.userId}::uuid
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
    LIMIT 1
  `;
  const row = rows[0] as
    | {
        cell_id: string;
        desired_state: string;
        ready: boolean;
        rekey_new_cell_id: string | null;
        rekey_retry_at: Date | null;
      }
    | undefined;
  if (!row) return unavailable("CELL_NOT_READY");
  if (row.desired_state !== "running" && row.desired_state !== "read_only") {
    return unavailable("CELL_STOPPED");
  }
  if (!row.ready) return unavailable("CELL_NOT_READY");
  return {
    state: "serving",
    cellId: row.cell_id,
    desiredState: row.desired_state,
    rekeyNewCellId: row.rekey_new_cell_id,
    rekeyRetryAt: row.rekey_retry_at,
  };
}

/** Why the mint wrote no token; Home shows each as unavailable, never as an error. */
type MintRefusal = Extract<
  CloudHomeUnavailableReason,
  "HOME_CLIENT_DISABLED" | "ACCOUNT_ACCESS_CLOSED"
>;

/** The owner's first-party Home login: the grant and token family that a credential names. */
export type HomeLogin = { grantId: string; familyId: string };

/**
 * Upserts the tenant's Home grant and reuses or opens its token family, inside
 * the caller's transaction. An access token (`mintHomeAccessToken`) and a
 * download ticket (`openHomeLoginForTicket`) both name this login, so the
 * gateway's one lookup decides both: a revoked grant, an account block and a
 * deletion end each of them. `minimumFamilyLifeSeconds` is how long the
 * returned family must still live: the gateway's lookup also ends at the
 * family's own expiry, so a credential that outlives the family would die early.
 */
async function openHomeLogin(
  tx: ExomemSql,
  principal: CloudHomePrincipal,
  resource: string,
  acceptedResources: readonly string[],
  minimumFamilyLifeSeconds: number
): Promise<(HomeLogin & { clientId: string }) | { refused: MintRefusal }> {
  const reviewerCredentialId = principal.reviewerCredentialId ?? null;
  const homeClient = await tx`
    SELECT id FROM exomem_oauth_clients WHERE admission_mode = 'first_party' AND enabled
  `;
  const homeClientId = (homeClient.rows[0] as { id: string } | undefined)?.id;
  if (!homeClientId) return { refused: "HOME_CLIENT_DISABLED" };
  // The tenant row before any grant row: the grant trigger of migration 0114 takes it FOR SHARE,
  // and a recovery takes it before revoking grants, so the retiring update below must not hold a
  // grant row while it waits. An account pending enrolment after a recovery gets no Home login.
  const tenantRows = await tx`
    /* exomem-cloud:home-lock-tenant */
    SELECT factors_pending_since IS NOT NULL AS pending FROM exomem_tenants
    WHERE id = ${principal.tenantId}::uuid FOR SHARE
  `;
  if ((tenantRows.rows[0] as { pending: boolean } | undefined)?.pending !== false) {
    return { refused: "ACCOUNT_ACCESS_CLOSED" };
  }
  // One active grant per owner, client and resource, so the mint reuses
  // only a grant that it could have written itself. It retires first a
  // Home grant from a reviewer credential that this session no longer
  // carries, which the upsert below would otherwise refuse on every call.
  // It also retires a grant that an interactive authorization wrote: one
  // that allows refresh, or holds a live access token issued for longer
  // than this mint issues. The check reads each token's own lifetime, so a
  // concurrent mint's fresh token never retires the grant. Revoking the
  // grant ends its families and tokens at the gateway's lookup.
  await tx`
    UPDATE exomem_oauth_grants AS oauth_grant
    SET revoked_at = now(), updated_at = now()
    FROM exomem_oauth_clients AS home_client
    WHERE home_client.id = oauth_grant.client_id
      AND home_client.admission_mode = 'first_party'
      AND oauth_grant.user_id = ${principal.userId}::uuid
      AND oauth_grant.tenant_id = ${principal.tenantId}::uuid
      AND oauth_grant.resource = ANY(${[...acceptedResources]}::text[])
      AND oauth_grant.revoked_at IS NULL
      AND (
        oauth_grant.reviewer_credential_id IS DISTINCT FROM ${reviewerCredentialId}::uuid
        OR oauth_grant.refresh_allowed
        OR EXISTS (
          SELECT 1 FROM exomem_oauth_access_tokens AS token
          WHERE token.grant_id = oauth_grant.id AND token.expires_at > now()
            AND token.expires_at - token.created_at
              > make_interval(secs => ${CLOUD_HOME_TOKEN_TTL_SECONDS})
        )
      )
  `;
  // The grant upsert locks the grant row, so concurrent mints for one
  // tenant reuse one family instead of racing to open two.
  const granted = await tx`
    /* exomem-cloud:home-grant */
    WITH principal AS (
      SELECT tenant.id AS tenant_id, tenant.owner_user_id AS user_id
      FROM exomem_tenants AS tenant
      WHERE tenant.id = ${principal.tenantId}::uuid
        AND tenant.owner_user_id = ${principal.userId}::uuid
        AND tenant.status NOT IN ('deletion_pending', 'deleted')
        AND NOT EXISTS (
          SELECT 1 FROM exomem_oauth_account_blocks AS block
          WHERE block.tenant_id = tenant.id AND block.owner_user_id = tenant.owner_user_id
        )
    )
    INSERT INTO exomem_oauth_grants (
      user_id, tenant_id, client_id, resource, scopes, refresh_allowed, reviewer_credential_id
    )
    SELECT principal.user_id, principal.tenant_id, ${homeClientId}::uuid, ${resource},
           ${HOME_SCOPES}::text[], false, ${reviewerCredentialId}::uuid
    FROM principal
    ON CONFLICT (user_id, tenant_id, client_id, resource) WHERE revoked_at IS NULL
    DO UPDATE SET updated_at = now()
    RETURNING id, client_id
  `;
  const grant = granted.rows[0] as { id: string; client_id: string } | undefined;
  // The session lookup refuses a blocked or deleting account, so this is the
  // window after it: an OAuth block or a deletion that began since then.
  if (!grant) return { refused: "ACCOUNT_ACCESS_CLOSED" };
  const reused = await tx`
    /* exomem-cloud:home-family */
    SELECT id FROM exomem_oauth_token_families
    WHERE grant_id = ${grant.id}::uuid AND client_id = ${grant.client_id}::uuid
      AND revoked_at IS NULL AND candidate_id IS NULL
      AND reviewer_credential_id IS NOT DISTINCT FROM ${reviewerCredentialId}::uuid
      AND expires_at > now() + make_interval(secs => ${minimumFamilyLifeSeconds})
    ORDER BY expires_at DESC
    LIMIT 1
  `;
  let familyId = (reused.rows[0] as { id: string } | undefined)?.id;
  if (!familyId) {
    const opened = await tx`
      INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at, reviewer_credential_id)
      VALUES (${grant.id}::uuid, ${grant.client_id}::uuid, now() + interval '30 days',
              ${reviewerCredentialId}::uuid)
      RETURNING id
    `;
    familyId = (opened.rows[0] as { id: string }).id;
  }
  return { grantId: grant.id, familyId, clientId: grant.client_id };
}

/**
 * The login a download ticket will name, for a session's principal, in its own
 * transaction. Its family outlives the ticket by the access-token margin, so
 * the family's expiry never ends a live ticket; only the grant, the account or
 * the cell do.
 */
export async function openHomeLoginForTicket(
  principal: CloudHomePrincipal,
  resource: string,
  acceptedResources: readonly string[],
  ticketLifetimeSeconds: number
): Promise<HomeLogin | { refused: MintRefusal }> {
  try {
    await assertPrincipalOwnsCloudCell(principal.tenantId);
  } catch (error) {
    if (error instanceof CloudPrincipalHasNoCellError) return { refused: "ACCOUNT_ACCESS_CLOSED" };
    throw error;
  }
  const login = await withExomemTransaction((tx) =>
    openHomeLogin(
      tx,
      principal,
      resource,
      acceptedResources,
      ticketLifetimeSeconds + CLOUD_HOME_TOKEN_TTL_SECONDS
    )
  );
  return "refused" in login ? login : { grantId: login.grantId, familyId: login.familyId };
}

/**
 * Mints one Home access token in one transaction: upsert the tenant's Home
 * grant, reuse or open its token family, and store the token's digest with a
 * 120-second expiry. The raw token exists only in the returned wrapper.
 */
export async function mintHomeAccessToken(
  principal: CloudHomePrincipal,
  resource: string,
  acceptedResources: readonly string[],
  signal?: AbortSignal
): Promise<{ token: SensitiveSecret } | { refused: MintRefusal }> {
  try {
    await assertPrincipalOwnsCloudCell(principal.tenantId);
  } catch (error) {
    // A deletion that began after servingCell read the cell has already
    // removed it; any other failure stays an error.
    if (error instanceof CloudPrincipalHasNoCellError) return { refused: "ACCOUNT_ACCESS_CLOSED" };
    throw error;
  }
  const token = new SensitiveSecret(generateExternalToken());
  const reviewerCredentialId = principal.reviewerCredentialId ?? null;
  return withExomemTransaction(async (tx) => {
    signal?.throwIfAborted();
    const login = await openHomeLogin(
      tx,
      principal,
      resource,
      acceptedResources,
      CLOUD_HOME_TOKEN_TTL_SECONDS
    );
    if ("refused" in login) return login;
    signal?.throwIfAborted();
    // Home mints one token per call and nothing in production prunes expired
    // access tokens, so each mint removes its own grant's expired ones.
    await tx`
      DELETE FROM exomem_oauth_access_tokens
      WHERE grant_id = ${login.grantId}::uuid AND expires_at <= now()
    `;
    await tx`
      /* exomem-cloud:home-access-token */
      INSERT INTO exomem_oauth_access_tokens (
        access_digest, grant_id, family_id, client_id, resource, scopes, expires_at,
        reviewer_credential_id
      ) VALUES (
        ${digestSecret(token.reveal())}, ${login.grantId}::uuid, ${login.familyId}::uuid,
        ${login.clientId}::uuid, ${resource}, ${HOME_SCOPES}::text[],
        now() + make_interval(secs => ${CLOUD_HOME_TOKEN_TTL_SECONDS}), ${reviewerCredentialId}::uuid
      )
    `;
    signal?.throwIfAborted();
    return { token };
  });
}

/**
 * The cell's JSON-RPC answer to `requestId`. A Streamable HTTP server answers a POST either as
 * one JSON message or as an event stream; in a stream it is the `message` event with that id.
 */
async function readCellAnswer(
  response: Response,
  maxBytes: number,
  requestId: string
): Promise<unknown> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    await readBoundedBytes(response, maxBytes)
  );
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "text/event-stream") return JSON.parse(text) as unknown;
  let answer: unknown;
  const parser = createParser({
    onEvent: (event) => {
      if (event.event !== undefined && event.event !== "message") return;
      // A resumable server's priming event carries no data; only a JSON message can answer.
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message && typeof message === "object" && "id" in message && message.id === requestId)
        answer = message;
    },
  });
  parser.feed(text);
  parser.reset({ consume: true });
  return answer;
}

/**
 * The gateway serves only a few calls of one app at a time and refuses the next with 429 before it
 * reaches the cell, so the same call, a write too, goes out again until it gets its turn.
 */
async function inTurn(send: () => Promise<Response>): Promise<Response> {
  for (const wait of TURN_WAITS_MS) {
    const response = await send();
    if (response.status !== 429) return response;
    await response.body?.cancel();
    await delay(wait + randomInt(100));
  }
  return send();
}

/** One stateless `tools/call` through the gateway, read through a schema. */
async function callHomeTool(
  principal: CloudHomePrincipal,
  call: HomeToolCall | CloudViewerToolCall,
  dependencies: CloudHomeDependencies,
  { timeoutMs, maxBytes: room }: CallLimits = { timeoutMs: CELL_CALL_TIMEOUT_MS }
): Promise<CellAnswer> {
  const { mcpUrl, acceptedResources } = loadExomemCloudResource(dependencies.env);
  const minted = await mintHomeAccessToken(principal, mcpUrl, acceptedResources);
  if ("refused" in minted) {
    logUnavailable(call.name, minted.refused);
    return { kind: "unavailable", view: unavailable(minted.refused) };
  }
  const { token } = minted;
  const requestId = randomUUID();
  let response: Response;
  try {
    response = await inTurn(() =>
      (dependencies.fetchCell ?? fetch)(mcpUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token.reveal()}`,
          "content-type": "application/json",
          // A Streamable HTTP server refuses a POST that does not accept both answer formats (406).
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          "mcp-method": "tools/call",
          "mcp-name": call.name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "tools/call",
          params: {
            name: call.name,
            arguments: call.arguments,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": HOME_CLIENT_INFO,
            },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
        // The bearer goes to the configured gateway and nowhere a redirect points.
        redirect: "error",
      })
    );
  } catch {
    logUnavailable(call.name, "CELL_UNREACHABLE", "transport");
    return { kind: "unavailable", view: unavailable("CELL_UNREACHABLE") };
  }

  let body: unknown;
  try {
    // Viewer content needs more room; an oversized answer remains unavailable, never truncated JSON.
    const maxBytes =
      room ??
      (call.name === "read_page" ||
      call.name === "query_records" ||
      call.name === "query_plan_items" ||
      // The notes of twenty releases, each of them several times in one answer.
      (call.name === "read_instructions" && call.arguments.section === "whats_new") ||
      (call.name === "inspect_memory" && call.arguments.operation === "graph.map")
        ? 1024 * 1024
        : MAX_CELL_ANSWER_BYTES);
    body = await readCellAnswer(response, maxBytes, requestId);
  } catch {
    body = undefined;
  }
  if (response.status !== 200) {
    // The gateway's own refusal when the cell is stopped or does not answer.
    const notReady =
      response.status === 503 &&
      (body as { error?: unknown } | undefined)?.error === "CELL_NOT_READY";
    const reason = notReady ? "CELL_NOT_READY" : "CELL_UNREACHABLE";
    logUnavailable(call.name, reason, `http_${response.status}`);
    return { kind: "unavailable", view: unavailable(reason) };
  }
  const answer = JsonRpcAnswer.safeParse(body);
  if (!answer.success || ("result" in answer.data && answer.data.id !== requestId)) {
    logUnavailable(call.name, "CELL_OUTDATED", "answer_shape");
    return { kind: "unavailable", view: unavailable("CELL_OUTDATED") };
  }
  if ("error" in answer.data) {
    // JSON-RPC's fixed codes: an unknown method or argument is an older image.
    const outdated = answer.data.error.code === -32601 || answer.data.error.code === -32602;
    const reason = outdated ? "CELL_OUTDATED" : "CELL_UNREACHABLE";
    logUnavailable(call.name, reason, `jsonrpc_${answer.data.error.code}`);
    return { kind: "unavailable", view: unavailable(reason) };
  }
  if (answer.data.result.isError) {
    // A tool that raised instead of answering. The one the contract expects is
    // an older image refusing the unknown `activity` section.
    logUnavailable(call.name, "CELL_OUTDATED", "tool_error");
    return { kind: "unavailable", view: unavailable("CELL_OUTDATED") };
  }
  const value = answer.data.result.structuredContent;
  // A search puts its refusal where its answer stands, under `result`.
  const refusal = z.union([CellRefusal, z.object({ result: CellRefusal })]).safeParse(value);
  if (!refusal.success) return { kind: "result", value };
  const { error } = "result" in refusal.data ? refusal.data.result : refusal.data;
  return { kind: "refused", code: error.code };
}

// The connection and its schedule are stored. Every other outcome, such as `retry_later` from a cell
// that was busy or could not look the connection up, stored nothing.
const RefreshScheduled = z.object({ outcome: z.literal("scheduled") });
/** A cell answers these while it takes no writes, as in a move. They pass, unlike a refusal of the source. */
const CELL_TAKES_NO_WRITES = new Set([
  "CLOUD_CELL_READ_ONLY",
  "CLOUD_CELL_REKEYING",
  "VAULT_READ_ONLY",
]);

/**
 * Asks the person's cell to keep their source connection with a schedule that is due now. The cell
 * answers before any fetch. The gateway adds the connection's identifier to this call.
 */
export async function startSourceRefresh(
  principal: CloudHomePrincipal,
  dependencies: CloudHomeDependencies = {}
): Promise<{ kind: "started" | "waits" | "not_started" } | { kind: "refused"; code: string }> {
  let answer: CellAnswer;
  try {
    const cell = await servingCell(principal);
    if (cell.state !== "serving") {
      return { kind: cell.reason === "CELL_STOPPED" ? "waits" : "not_started" };
    }
    if (cell.desiredState !== "running") return { kind: "waits" };
    answer = await callHomeTool(
      principal,
      {
        name: "manage_memory",
        arguments: {
          operation: "records.refresh_source",
          arguments: { connection: { provider: SOURCE_PROVIDER }, schedule: {} },
        },
      },
      dependencies,
      { timeoutMs: CELL_SAVE_TIMEOUT_MS }
    );
  } catch {
    // The connection is made by now, so a failure here only means that the fetch has not started.
    logUnavailable("manage_memory", "SOURCE_REFRESH_NOT_SENT");
    return { kind: "not_started" };
  }
  if (answer.kind === "unavailable") return { kind: "not_started" };
  if (answer.kind === "refused") {
    logUnavailable(
      "manage_memory",
      "SOURCE_REFRESH_REFUSED",
      ERROR_CODE_FORMAT.test(answer.code) ? answer.code : "refused"
    );
    return CELL_TAKES_NO_WRITES.has(answer.code)
      ? { kind: "waits" }
      : { kind: "refused", code: answer.code };
  }
  return { kind: RefreshScheduled.safeParse(answer.value).success ? "started" : "not_started" };
}

/** Fixed viewer reads share Home's owner checks, token mint and gateway boundary. */
export async function callCloudViewerTool(
  principal: CloudHomePrincipal,
  call: CloudViewerToolCall,
  dependencies: CloudHomeDependencies = {},
  limits?: CallLimits
): Promise<CellAnswer> {
  const cell = await servingCell(principal);
  if (cell.state !== "serving") return { kind: "unavailable", view: cell };
  return callHomeTool(principal, call, dependencies, limits);
}

/** Both levels from a `memory_settings` reply, or null when it holds no readable involvement setting. */
function involvementLevels(value: unknown): Levels | null {
  const answer = MemorySettingsAnswer.safeParse(value);
  if (!answer.success) return null;
  for (const setting of answer.data.settings) {
    const involvement = InvolvementSetting.safeParse(setting);
    if (!involvement.success) continue;
    const { applies, value: level, other_context } = involvement.data;
    return Levels.safeParse({ ...other_context, [applies]: level }).data ?? null;
  }
  return null;
}

/**
 * The cell keeps no revision for a caller without a session, so the shown levels name themselves.
 * A write compares this name with the levels it finds.
 */
function levelsRevision({ coding, conversation }: Levels): string {
  return `coding=${coding};conversation=${conversation}`;
}

function levelsFromAnswer(
  answer: CellAnswer,
  desiredState: ServingCell["desiredState"]
): CloudHomeLevelsView {
  if (answer.kind === "result") {
    const levels = involvementLevels(answer.value);
    if (levels) {
      const readOnly = desiredState === "read_only";
      return {
        state: "live",
        revision: levelsRevision(levels),
        writable: !readOnly,
        locked_by: readOnly ? "read_only" : null,
        levels: {
          coding: { level: levels.coding },
          conversation: { level: levels.conversation },
        },
      };
    }
    logUnavailable("memory_settings", "CELL_OUTDATED", "levels_shape");
    return unavailable("CELL_OUTDATED");
  }
  if (answer.kind === "refused") {
    logUnavailable(
      "memory_settings",
      "CELL_UNREACHABLE",
      ERROR_CODE_FORMAT.test(answer.code) ? answer.code : "refused"
    );
    return unavailable("CELL_UNREACHABLE");
  }
  return answer.view;
}

async function readCloudHomeLevels(
  principal: CloudHomePrincipal,
  dependencies: CloudHomeDependencies = {}
): Promise<CloudHomeLevelsView> {
  const cell = await servingCell(principal);
  if (cell.state !== "serving") return cell;
  const answer = await callHomeTool(
    principal,
    { name: "memory_settings", arguments: {} },
    dependencies
  );
  return levelsFromAnswer(answer, cell.desiredState);
}

/** Sets (`level`) or clears (`null`) one context's level, unless the levels are no longer those of `expectedRevision`. */
async function writeCloudHomeLevel(
  principal: CloudHomePrincipal,
  change: { context: CloudHomeContext; level: CloudHomeLevel | null; expectedRevision: string },
  dependencies: CloudHomeDependencies = {}
): Promise<CloudHomeLevelWrite> {
  const cell = await servingCell(principal);
  if (cell.state !== "serving") return { kind: "unavailable", view: cell };
  if (cell.desiredState === "read_only") {
    // The cell refuses every writer while read-only; asking would only spend a call.
    return {
      kind: "refused",
      code:
        tenantLockEnabled() && cell.rekeyNewCellId ? "CLOUD_CELL_REKEYING" : "CLOUD_CELL_READ_ONLY",
      current: await readCloudHomeLevels(principal, dependencies),
    };
  }
  const current = await readCloudHomeLevels(principal, dependencies);
  if (current.state !== "live") return { kind: "unavailable", view: current };
  if (current.revision !== change.expectedRevision)
    return { kind: "refused", code: "PREFERENCE_CONFLICT", current };
  const answer = await callHomeTool(
    principal,
    {
      name: "memory_settings",
      arguments:
        change.level === null
          ? { reset: ["involvement"], context: change.context }
          : { change: { involvement: change.level }, context: change.context },
    },
    dependencies
  );
  if (answer.kind === "refused" && LEVEL_REFUSALS.has(answer.code as LevelRefusal)) {
    return {
      kind: "refused",
      code: answer.code as LevelRefusal,
      current: await readCloudHomeLevels(principal, dependencies),
    };
  }
  const view = levelsFromAnswer(answer, cell.desiredState);
  return view.state === "live" ? { kind: "written", view } : { kind: "unavailable", view };
}

/**
 * One `read_instructions` section of the owner's cell, read through `parse`. An older
 * image refuses a section it does not know, and an answer `parse` cannot read
 * is treated the same way: both are CELL_OUTDATED, never an error.
 */
async function readBootstrapSection<T>(
  principal: CloudHomePrincipal,
  section: BootstrapSection,
  parse: (value: unknown) => T | null,
  dependencies: CloudHomeDependencies
): Promise<{ state: "live"; value: T } | CloudHomeUnavailable> {
  const cell = await servingCell(principal);
  if (cell.state !== "serving") return cell;
  const answer = await callHomeTool(
    principal,
    { name: "read_instructions", arguments: { profile: "compact", section } },
    dependencies
  );
  if (answer.kind === "refused") {
    logUnavailable(
      "read_instructions",
      "CELL_UNREACHABLE",
      ERROR_CODE_FORMAT.test(answer.code) ? answer.code : "refused"
    );
    return unavailable("CELL_UNREACHABLE");
  }
  if (answer.kind === "unavailable") return answer.view;
  const value = parse(answer.value);
  if (value === null) {
    logUnavailable("read_instructions", "CELL_OUTDATED", `${section}_shape`);
    return unavailable("CELL_OUTDATED");
  }
  return { state: "live", value };
}

async function readCloudHomeActivity(
  principal: CloudHomePrincipal,
  dependencies: CloudHomeDependencies = {}
): Promise<CloudHomeActivityView> {
  const read = await readBootstrapSection(
    principal,
    "activity",
    (value) => {
      const parsed = ActivityAnswer.safeParse(value);
      if (!parsed.success) return null;
      return "activity" in parsed.data ? parsed.data.activity : parsed.data;
    },
    dependencies
  );
  if (read.state !== "live") return read;
  const own = await homeGrants(principal, read.value.events);
  // What the owner reads in Home is not an app that recalls. What they save there is a save.
  const events = read.value.events.filter(
    ({ app_id, action }) => action !== "recalled" || !app_id || !own.has(app_id)
  );
  const left = events.length < read.value.events.length;
  return { state: "live", ...read.value, events, ...(left && { home_reads: true as const }) };
}

/** Home's own logins among the apps that these events name. */
async function homeGrants(
  principal: CloudHomePrincipal,
  events: readonly { app_id?: string | null }[]
): Promise<ReadonlySet<string>> {
  const named = [...new Set(events.flatMap(({ app_id }) => app_id ?? []))];
  if (named.length === 0) return new Set();
  const { rows } = await executeExomemSql`
    SELECT oauth_grant.id FROM exomem_oauth_grants AS oauth_grant
    JOIN exomem_oauth_clients AS client ON client.id = oauth_grant.client_id
    WHERE oauth_grant.tenant_id = ${principal.tenantId}::uuid
      AND client.admission_mode = 'first_party'
      AND oauth_grant.id = ANY(${named}::uuid[])
  `;
  return new Set((rows as { id: string }[]).map(({ id }) => id));
}

/**
 * The releases this owner has not dismissed. The cell read and the owner's
 * stored dismissal run together, so the notes add no serial wait to Home's load.
 */
async function readCloudHomeWhatsNew(
  principal: CloudHomePrincipal,
  dependencies: CloudHomeDependencies = {}
): Promise<CloudHomeWhatsNewView> {
  const [read, anchors] = await Promise.all([
    readBootstrapSection(
      principal,
      "whats_new",
      (value) => {
        const parsed = WhatsNewAnswer.safeParse(value);
        return parsed.success ? parsed.data.whats_new : null;
      },
      dependencies
    ),
    readWhatsNewAnchors(principal),
  ]);
  if (read.state !== "live") return read;
  if (!anchors) return unavailable("CELL_NOT_READY");
  const { version, releases } = read.value;
  return {
    state: "live",
    version,
    releases: selectWhatsNew({ running: version, releases, ...anchors }),
  };
}

/**
 * One import's filing on the cell. A cell without the filer refuses the call: a cell from
 * before the doors refuses the tool (an outdated answer), and a later one without the filing
 * view refuses the operation or its arguments. Home then offers the assistant prompt instead.
 */
function filingUnavailable({ reason }: CloudHomeUnavailable): FilingView {
  return reason === "CELL_OUTDATED" ? { state: "not_offered" } : { state: "unavailable", reason };
}

// The cell's refusal codes for an operation or view it does not offer: the doors' own two, and
// the status of `adoption_run` for an unknown view. A closed set of the cell's protocol codes.
const NOT_OFFERED = new Set(["INVALID_OPERATION", "INVALID_ARGUMENT", "IMPORT_REQUEST_INVALID"]);

function filingFromAnswer(tool: HomeToolCall["name"], answer: CellAnswer): FilingView {
  if (answer.kind === "unavailable") return filingUnavailable(answer.view);
  if (answer.kind === "refused") {
    // Arguments a cell with the filer refuses are a contract break rather than an older cell;
    // Home still offers the assistant prompt, and the code alone goes to the log.
    if (answer.code === "INVALID_ARGUMENT") logUnavailable(tool, "NOT_OFFERED", answer.code);
    if (NOT_OFFERED.has(answer.code)) return { state: "not_offered" };
    logUnavailable(
      tool,
      "CELL_UNREACHABLE",
      ERROR_CODE_FORMAT.test(answer.code) ? answer.code : "refused"
    );
    return { state: "unavailable", reason: "CELL_UNREACHABLE" };
  }
  // A door answers with the operation's reply as it is.
  const parsed = filingRecord.safeParse(answer.value);
  // A cell that answers the view runs the filer, so an unexpected record is no older cell.
  // The log names the failure only: the record holds file paths.
  if (!parsed.success) {
    logUnavailable(tool, "FILING_UNREADABLE", "filing_shape");
    return { state: "unavailable", reason: "FILING_UNREADABLE" };
  }
  return { state: "live", filing: parsed.data };
}

/**
 * Reads one import's filing record, or with `wake` registers the stage under this login first.
 * The wake makes no filing call in the request and answers the same record. A read-only cell
 * files nothing, so it is only read.
 */
async function cloudHomeFiling(
  principal: CloudHomePrincipal,
  importId: string,
  wake: boolean,
  dependencies: CloudHomeDependencies = {}
): Promise<FilingView> {
  const cell = await servingCell(principal);
  if (cell.state !== "serving") return filingUnavailable(cell);
  const call =
    wake && cell.desiredState === "running" ? filingWakeCall(importId) : filingStatusCall(importId);
  return filingFromAnswer(call.name, await callHomeTool(principal, call, dependencies));
}

const HOME_HEADERS = {
  "cache-control": "private, no-store, max-age=0",
  "referrer-policy": "no-referrer",
};

const LevelChangeBody = z.strictObject({
  context: Context,
  level: Level.nullable(),
  expected_revision: z.string().min(1).max(128),
});

export function respond(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HOME_HEADERS });
}

export function errorResponse(error: unknown): Response {
  const response = safeErrorResponse(error);
  for (const [name, value] of Object.entries(HOME_HEADERS)) response.headers.set(name, value);
  return response;
}

const homeChannelOff = () =>
  new ExomemHostedError({ code: "NOT_FOUND", status: 404, message: "not found" });

const levelRefusalMessages: Record<LevelRefusal, string> = {
  PREFERENCE_CONFLICT: "the levels changed since they were read",
  CLOUD_CELL_READ_ONLY: "the account is read-only",
  CLOUD_CELL_REKEYING: "a re-key is running; retry when it finishes",
  PREFERENCE_OPERATOR_OVERRIDE: "an operator setting fixes the level",
};

/** `GET` and `PUT /api/exomem/cloud/home/levels`. */
export async function handleCloudHomeLevelsRequest(
  request: Request,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  try {
    if (!cloudHomeChannelEnabled(dependencies.env)) throw homeChannelOff();
    const session = await resolveExomemSession(request);
    if (request.method === "GET") return respond(await readCloudHomeLevels(session, dependencies));
    validateMutationRequest(request, session);
    const parsed = LevelChangeBody.safeParse(await readBoundedJsonRequest(request, 4 * 1024));
    if (!parsed.success) throw exomemErrors.invalidRequest();
    const outcome = await writeCloudHomeLevel(
      session,
      {
        context: parsed.data.context,
        level: parsed.data.level,
        expectedRevision: parsed.data.expected_revision,
      },
      dependencies
    );
    if (outcome.kind === "written") return respond(outcome.view);
    if (outcome.kind === "refused") {
      return respond(
        {
          success: false,
          error: {
            code: outcome.code,
            message: levelRefusalMessages[outcome.code],
            retryable: false,
          },
          current: outcome.current,
        },
        409
      );
    }
    return respond(outcome.view, 503);
  } catch (error) {
    return errorResponse(error);
  }
}

/** `GET /api/exomem/cloud/home/live`: recent activity and the note count. */
export async function handleCloudHomeLiveRequest(
  request: Request,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  try {
    if (!cloudHomeChannelEnabled(dependencies.env)) throw homeChannelOff();
    const session = await resolveExomemSession(request);
    return respond(await readCloudHomeActivity(session, dependencies));
  } catch (error) {
    return errorResponse(error);
  }
}

// C5 names each import with a UUID; only that shape becomes a stage path on the cell.
const ImportId = z.uuid();

/** `GET` and `POST /api/exomem/cloud/home/filing/<import id>`: one import's filing. */
export async function handleCloudHomeFilingRequest(
  request: Request,
  importId: string,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  try {
    if (!cloudHomeChannelEnabled(dependencies.env)) throw homeChannelOff();
    const session = await resolveExomemSession(request);
    // `POST` wakes the filer for this import under the session's login; `GET` only reads.
    const wake = request.method === "POST";
    if (wake) validateMutationRequest(request, session);
    const parsed = ImportId.safeParse(importId);
    if (!parsed.success) throw exomemErrors.invalidRequest();
    return respond(await cloudHomeFiling(session, parsed.data, wake, dependencies));
  } catch (error) {
    return errorResponse(error);
  }
}

const PasteBody = z.strictObject({ text: z.string().max(HOME_PASTE_MAX_BYTES) });
// The writer's full detail carries canonical custody separately from graph sync.
const PastedSourceReceipt = z.object({
  id: z.string().min(1).max(128),
  capture_outcome: z.literal("reused").optional(),
  warnings: HomePasteWarnings.optional().catch(undefined),
  source_projection: z.unknown().optional(),
  diagnostics: z.object({
    operational: z.object({
      ok: z.literal(true),
      terminal: z.literal(true),
      state: z.enum(["committed", "settled"]),
      mutated: z.boolean(),
      receipt_id: z.string().min(1).max(128),
      path: z.string().startsWith("Knowledge Base/Sources/").endsWith(".md"),
      warnings_count: z.number().int().nonnegative(),
    }),
  }),
});

// Only a refused token mint comes before the call. The gateway's CELL_NOT_READY also covers a
// connection lost after the request was written, and a cell refusal can carry an uncertain
// outcome, so both stay unknown.
const PASTE_NOT_SENT: ReadonlySet<CloudHomeUnavailableReason> = new Set([
  "HOME_CLIENT_DISABLED",
  "ACCOUNT_ACCESS_CLOSED",
]);

/** What the writer took out of the text. Its other notes about a save are for assistants. */
const TAKEN_OUT = /^Removed .+ before saving\./;

function pasteOutcome(answer: CellAnswer): HomePasteOutcome {
  if (answer.kind === "unavailable" && PASTE_NOT_SENT.has(answer.view.reason)) {
    return { state: "unavailable" };
  }
  if (answer.kind !== "result") return { state: "unknown" };
  const receipt = PastedSourceReceipt.safeParse(answer.value);
  if (!receipt.success || receipt.data.source_projection !== undefined) return { state: "unknown" };
  const { state, mutated, warnings_count } = receipt.data.diagnostics.operational;
  const sent = receipt.data.warnings ?? [];
  const warnings = sent
    .filter((warning) => TAKEN_OUT.test(warning))
    .map((warning) => warning.replace("Tell the person; the", "The"));
  // A note that did not arrive may be one of those, so it still counts.
  const missing = Math.max(0, warnings_count - sent.length);
  const warningSummary = { warnings, warningCount: warnings.length + missing };
  if (state === "committed" && mutated && receipt.data.capture_outcome === undefined) {
    return { state: "saved", ...warningSummary };
  }
  if (state === "settled" && !mutated && receipt.data.capture_outcome === "reused") {
    return { state: "already_saved", ...warningSummary };
  }
  return { state: "unknown" };
}

/** `POST /api/exomem/cloud/home/paste`: store one piece of text on the owner's cell. */
export async function handleCloudHomePasteRequest(
  request: Request,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  try {
    if (!cloudHomeChannelEnabled(dependencies.env)) throw homeChannelOff();
    const session = await resolveExomemSession(request);
    validateMutationRequest(request, session);
    if (session.reviewerCredentialId) throw exomemErrors.entitlementDenied();
    // JSON can encode one ASCII character as six bytes, plus the object wrapper.
    const parsed = PasteBody.safeParse(
      await readBoundedJsonRequest(request, HOME_PASTE_MAX_BYTES * 6 + 64)
    );
    if (!parsed.success) throw exomemErrors.invalidRequest();
    const issue = homePasteInputIssue(parsed.data.text);
    if (issue && issue !== "markup") throw exomemErrors.invalidRequest();
    const cell = await servingCell(session);
    if (cell.state !== "serving" || cell.desiredState !== "running") {
      return respond({ state: "unavailable" } satisfies HomePasteOutcome);
    }
    if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.ownerHomePasteTenant, session.tenantId))) {
      throw exomemErrors.rateLimited();
    }
    // The Source writer strips outer whitespace. Check and send the body it renders.
    const text = parsed.data.text.trim();
    const markup = issue === "markup" ? "markup" : await homePasteMarkup(text);
    if (markup === "busy") throw exomemErrors.rateLimited();
    if (markup === "unavailable") {
      logUnavailable("save_source", "HOME_PASTE_CHECK_UNAVAILABLE");
      throw new ExomemHostedError({
        code: "HOME_PASTE_CHECK_UNAVAILABLE",
        status: 503,
        message: "the paste check is unavailable",
        retryable: true,
      });
    }
    if (markup === "markup") {
      throw new ExomemHostedError({
        code: "HOME_PASTE_MARKUP_UNSUPPORTED",
        status: 400,
        message: "this paste contains a web address or HTML",
      });
    }
    if (markup === "too_complex") {
      throw new ExomemHostedError({
        code: "HOME_PASTE_TOO_COMPLEX",
        status: 400,
        message: "this paste is too complex to check",
      });
    }
    const answer = await callHomeTool(
      session,
      {
        name: "save_source",
        // The route chooses the kind used by the Source registry. The text is never a title or path.
        arguments: {
          title: "Pasted text",
          source_kind: "pasted-text",
          content: text,
          detail: "full",
          // A fixed title does not need a same-day collision search.
          options: { slug: `paste-${randomUUID()}` },
        },
      },
      dependencies,
      { timeoutMs: CELL_SAVE_TIMEOUT_MS }
    );
    return respond(pasteOutcome(answer));
  } catch (error) {
    return errorResponse(error);
  }
}

const WhatsNewDismissalBody = z.strictObject({ version: z.string().max(32) });

/**
 * `GET /api/exomem/cloud/home/whats-new` reads the releases the owner has not
 * dismissed; Home asks once per page load, not on its poll. `POST` records the
 * dismissal for the session's own tenant.
 */
export async function handleCloudHomeWhatsNewRequest(
  request: Request,
  dependencies: CloudHomeDependencies = {}
): Promise<Response> {
  try {
    if (!cloudHomeChannelEnabled(dependencies.env)) throw homeChannelOff();
    const session = await resolveExomemSession(request);
    if (request.method === "GET") {
      return respond(await readCloudHomeWhatsNew(session, dependencies));
    }
    validateMutationRequest(request, session);
    const parsed = WhatsNewDismissalBody.safeParse(await readBoundedJsonRequest(request, 1024));
    if (!parsed.success || !isReleaseVersion(parsed.data.version)) {
      throw exomemErrors.invalidRequest();
    }
    await recordWhatsNewDismissal(session, parsed.data.version);
    return respond({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
