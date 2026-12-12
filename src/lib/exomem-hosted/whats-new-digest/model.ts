/**
 * The monthly ranking: one OpenRouter chat-completions call with a
 * structured-output schema (`send-monthly-whats-new-digest`, D2). Substrate's
 * first model call. The model id comes only from configuration.
 *
 * Plain `fetch`, not the SDK: one call a month needs a URL, two headers and
 * a body, the stand-in server of the tests speaks the same HTTP, and the SDK
 * would add a dependency for a request this size. The request follows
 * https://openrouter.ai/docs/features/structured-outputs and
 * https://openrouter.ai/docs/features/provider-routing (`require_parameters`
 * leaves out endpoints that ignore the schema).
 *
 * The model returns identifiers only. The email shows each note's own text.
 */

import { createHash } from "node:crypto";
import { resolveSelection, type MonthNote, type NoteId } from "./notes";
import { MAX_PICKS, MIN_PICKS } from "./pick-bounds";
import { modelConfigured, type WhatsNewDigestConfig } from "./config";
import { timeoutWithin } from "./time-budget";

const CHAT_PATH = "chat/completions";
const ATTEMPT_TIMEOUT_MS = 25_000;
/** Ranking a month takes seconds; an attempt with less than this left would only time out. */
const MIN_ATTEMPT_MS = 15_000;
const MAX_RESPONSE_TOKENS = 1024;
const RETRY_DELAY_MS = 2_000;

const SYSTEM_PROMPT = [
  "You help choose what a monthly product update email tells owners of Evermatter, a personal memory service that an AI assistant uses on the owner's behalf.",
  "You receive every user-visible change of one month. Each is a release version, a position in that release, an optional short title and one sentence.",
  `Pick the ${MIN_PICKS} to ${MAX_PICKS} changes that a typical owner is most likely to notice and use, most noticeable first.`,
  `Pick none when fewer than ${MIN_PICKS} changes would interest a typical owner. Return an empty list then.`,
  "Pick only changes from the list, each once, named by its release version and position. Never invent or reword a change.",
].join("\n");

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    picks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          version: { type: "string" },
          position: { type: "integer" },
        },
        required: ["version", "position"],
        additionalProperties: false,
      },
    },
  },
  required: ["picks"],
  additionalProperties: false,
} as const;

export type RankingOutcome =
  /**
   * `picks` is the model's ranked answer: none, or 3 to 6 notes. `modelId` is the
   * name configuration asked for; `modelReported` is the model the API says answered, with the provider that
   * served it when the API names one, because one OpenRouter model can be served by providers that differ.
   */
  | {
      kind: "ranked";
      picks: NoteId[];
      modelId: string;
      modelReported: string;
      promptVersion: string;
    }
  | { kind: "not_configured" }
  | { kind: "unavailable" }
  /** The run's time budget could not cover an attempt, so no call was made: not a model outage. */
  | { kind: "out_of_time" };

type Fetch = typeof fetch;

function notesPrompt(notes: readonly MonthNote[]): string {
  return notes
    .map(
      (note) =>
        `release ${note.version}, position ${note.position}: ${note.title ? `${note.title}. ` : ""}${note.text}`
    )
    .join("\n");
}

/** The schema cannot bound a list's length, so the cap is applied to the ranked list here. */
function capPicks(ids: NoteId[]): NoteId[] {
  return ids.slice(0, MAX_PICKS);
}

/** The bar is the digest's own rule; a list below it is the model's "none". */
function applyBar(ranked: NoteId[]): NoteId[] {
  return ranked.length < MIN_PICKS ? [] : ranked;
}

/** The request body; `promptVersionOf` hashes its shape, so a change to it is a new prompt identity. */
function requestBody(modelId: string, userContent: string, providerId: string | null) {
  return {
    model: modelId,
    max_tokens: MAX_RESPONSE_TOKENS,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "whats_new_picks", strict: true, schema: RESPONSE_SCHEMA },
    },
    provider:
      providerId === null
        ? { require_parameters: true }
        : { require_parameters: true, order: [providerId], allow_fallbacks: false },
  };
}

/**
 * Everything that decides what a ranking says, as data: the system prompt, the
 * output schema, the note line format (read off two sample notes through the
 * real formatter), the request's endpoint and body shape, and what the
 * answer's post-processing does (read off two sample answers through the real
 * cap and bar: one past the cap, one under the bar).
 */
export function promptIdentityParts() {
  const noteLines = notesPrompt([
    { version: "1.2.3", position: 0, title: "A title", text: "A sentence." },
    { version: "1.2.3", position: 1, title: null, text: "A sentence alone." },
  ]);
  const sampleIds = (count: number): NoteId[] =>
    Array.from({ length: count }, (_, position) => ({ version: "1.2.3", position }));
  return {
    system: SYSTEM_PROMPT,
    schema: RESPONSE_SCHEMA,
    noteLines,
    // The model id is configuration, not identity: the measurement records it beside the hash.
    request: { path: CHAT_PATH, body: requestBody("", "", null) },
    maxTokens: MAX_RESPONSE_TOKENS,
    answerRules: [
      applyBar(capPicks(sampleIds(MAX_PICKS + 2))),
      applyBar(capPicks(sampleIds(MIN_PICKS - 1))),
    ],
  };
}

/**
 * The prompt's identity: a hash of `promptIdentityParts`. A change to any part
 * changes the hash, and a changed hash restarts the measurement's count, so no
 * version number is kept by hand.
 */
export function promptVersionOf(
  parts: ReturnType<typeof promptIdentityParts> = promptIdentityParts()
): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export const WHATS_NEW_PROMPT_VERSION = promptVersionOf();

class AttemptFailed extends Error {
  constructor(readonly retryable: boolean) {
    super("ranking attempt failed");
  }
}

class OutOfTime extends Error {}

/**
 * One answer from the model, read through the schema and checked against the month's notes.
 * The reading follows OpenRouter's OpenAI-compatible chat-completions response
 * (`choices[0].message.content`, `choices[0].finish_reason`, top-level `model`);
 * it is to be confirmed by the first real call.
 */
function readAnswer(
  body: unknown,
  notes: readonly MonthNote[]
): { picks: NoteId[]; modelReported: string } {
  const response = body as {
    model?: unknown;
    provider?: unknown;
    choices?: Array<{
      finish_reason?: unknown;
      message?: { content?: unknown; refusal?: unknown } | null;
    }>;
  } | null;
  const choice = Array.isArray(response?.choices) ? response.choices[0] : undefined;
  // A cut-off, filtered or refused answer may not match the schema; none is an answer.
  if (!choice || choice.finish_reason !== "stop" || (choice.message?.refusal ?? null) !== null) {
    throw new AttemptFailed(true);
  }
  // The measurement compares the model that answered, so an answer that does not say which is no answer.
  if (typeof response?.model !== "string" || response.model === "") throw new AttemptFailed(true);
  const text = choice.message?.content;
  if (typeof text !== "string") throw new AttemptFailed(true);
  let answer: { picks?: unknown };
  try {
    answer = JSON.parse(text) as { picks?: unknown };
  } catch {
    throw new AttemptFailed(true);
  }
  if (!Array.isArray(answer.picks)) throw new AttemptFailed(true);
  const ids = (answer.picks as Array<{ version?: unknown; position?: unknown }>).map((pick) => ({
    version: String(pick?.version),
    position: Number(pick?.position),
  }));
  const ranked = capPicks(ids);
  // An identifier that names no note of the month, or names one twice, is a bad answer, not "none".
  if (!resolveSelection(notes, ranked)) throw new AttemptFailed(true);
  const served =
    typeof response.provider === "string" && response.provider !== ""
      ? ` via ${response.provider}`
      : "";
  return { picks: applyBar(ranked), modelReported: `${response.model}${served}` };
}

async function attempt(
  notes: readonly MonthNote[],
  config: WhatsNewDigestConfig,
  modelId: string,
  apiKey: string,
  fetchImpl: Fetch,
  deadlineAt: number | undefined
): Promise<{ picks: NoteId[]; modelReported: string }> {
  // An attempt gets its full timeout or what the run's budget leaves; one that
  // the budget cannot give a useful part of is not started (the next daily run tries).
  const timeout = timeoutWithin(deadlineAt, ATTEMPT_TIMEOUT_MS, MIN_ATTEMPT_MS);
  if (timeout === null) throw new OutOfTime();
  let response: Response;
  try {
    response = await fetchImpl(
      new URL(CHAT_PATH, `${config.openrouterBaseUrl.replace(/\/+$/, "")}/`),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody(modelId, notesPrompt(notes), config.providerId)),
        signal: AbortSignal.timeout(timeout),
      }
    );
  } catch {
    throw new AttemptFailed(true);
  }
  if (!response.ok) {
    // A rate limit, an overload or a server error may pass; a rejected request or key will not.
    throw new AttemptFailed(response.status === 429 || response.status >= 500);
  }
  try {
    return readAnswer(await response.json(), notes);
  } catch (error) {
    throw error instanceof AttemptFailed ? error : new AttemptFailed(true);
  }
}

/**
 * Ranks a month's notes. With no key configured no call is made. A failed
 * attempt that may pass is tried once more; any failure leaves the month
 * waiting for the next daily run.
 */
export async function rankMonthNotes(
  notes: readonly MonthNote[],
  config: WhatsNewDigestConfig,
  options: { fetchImpl?: Fetch; retryDelayMs?: number; deadlineAt?: number } = {}
): Promise<RankingOutcome> {
  if (!modelConfigured(config)) return { kind: "not_configured" };
  const { modelId, openrouterApiKey } = config;
  const fetchImpl = options.fetchImpl ?? fetch;
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      const answer = await attempt(
        notes,
        config,
        modelId,
        openrouterApiKey,
        fetchImpl,
        options.deadlineAt
      );
      return {
        kind: "ranked",
        picks: answer.picks,
        modelId,
        modelReported: answer.modelReported,
        promptVersion: WHATS_NEW_PROMPT_VERSION,
      };
    } catch (error) {
      if (error instanceof OutOfTime)
        return tries === 0 ? { kind: "out_of_time" } : { kind: "unavailable" };
      if (!(error instanceof AttemptFailed) || !error.retryable || tries === 1) break;
      await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? RETRY_DELAY_MS));
    }
  }
  return { kind: "unavailable" };
}
