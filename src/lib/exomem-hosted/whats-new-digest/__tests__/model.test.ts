import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { whatsNewDigestConfig } from "../config";
import {
  promptIdentityParts,
  promptVersionOf,
  rankMonthNotes,
  WHATS_NEW_PROMPT_VERSION,
} from "../model";
import type { MonthNote } from "../notes";
import { startModel, type ModelStandIn } from "./stand-ins";

// The ranking's branches that the workflow test does not drive: what the code makes of an answer
// that is short, long or wrong, and of a request the API rejects. The answers are served over HTTP
// in the shape OpenRouter returns.

const notes: MonthNote[] = Array.from({ length: 8 }, (_, position) => ({
  version: "1.0.0",
  position,
  title: null,
  text: `Change ${position}.`,
}));
const at = (...positions: number[]) =>
  positions.map((position) => ({ version: "1.0.0", position }));

describe("the monthly ranking call", () => {
  let model: ModelStandIn;
  const config = () => ({
    ...whatsNewDigestConfig({}),
    openrouterBaseUrl: model.origin,
    openrouterApiKey: "test-key",
    modelId: "test-model",
  });
  const rank = (
    overrides: {
      openrouterApiKey?: string | null;
      modelId?: string | null;
      providerId?: string | null;
    } = {}
  ) => rankMonthNotes(notes, { ...config(), ...overrides }, { retryDelayMs: 0 });

  before(async () => {
    model = await startModel();
  });
  after(() => model.close());

  it("reads an answer under the bar of three as none", async () => {
    model.requests.length = 0;
    model.answers.push({ picks: at(3, 1) });
    assert.deepEqual(await rank(), {
      kind: "ranked",
      picks: [],
      modelId: "test-model",
      modelReported: "test-model",
      promptVersion: WHATS_NEW_PROMPT_VERSION,
    });
  });

  it("records the provider that served the answer, so a measurement on one provider does not cover another", async () => {
    model.answers.push({ picks: at(0, 1, 2), provider: "Provider A" });
    const outcome = await rank();
    assert.equal(outcome.kind === "ranked" && outcome.modelReported, "test-model via Provider A");
  });

  it("keeps the first six of a longer ranked list", async () => {
    model.answers.push({ picks: at(7, 6, 5, 4, 3, 2, 1, 0) });
    const outcome = await rank();
    assert.ok(outcome.kind === "ranked");
    assert.deepEqual(outcome.picks, at(7, 6, 5, 4, 3, 2));
  });

  it("leaves the month waiting, after one retry, when the model names a note the month does not have", async () => {
    model.requests.length = 0;
    model.answers.push(
      { picks: [...at(0, 1), { version: "9.9.9", position: 0 }] },
      { picks: at(0, 0, 1) }
    );
    assert.deepEqual(await rank(), { kind: "unavailable" });
    assert.equal(model.requests.length, 2);
  });

  it("sends the request in OpenRouter's shape, naming the configured model", async () => {
    model.requests.length = 0;
    model.answers.push({ picks: at(0, 1, 2) });
    await rank();
    const [request] = model.requests;
    assert.equal(request!.headers.authorization, "Bearer test-key");
    assert.equal(request!.json.model, "test-model");
    assert.deepEqual(request!.json.provider, { require_parameters: true });
  });

  it("keeps every call on the configured provider, with no fallback", async () => {
    model.requests.length = 0;
    model.answers.push({ picks: at(0, 1, 2) });
    await rank({ providerId: "Provider A" });
    assert.deepEqual(model.requests[0]!.json.provider, {
      require_parameters: true,
      order: ["Provider A"],
      allow_fallbacks: false,
    });
  });

  it("leaves the month waiting, after one retry, when an answer is cut off", async () => {
    model.requests.length = 0;
    model.answers.push(
      { picks: at(0, 1, 2), finishReason: "length" },
      { picks: at(0, 1, 2), finishReason: "length" }
    );
    assert.deepEqual(await rank(), { kind: "unavailable" });
    assert.equal(model.requests.length, 2);
  });

  it("leaves the month waiting, after one retry, when the model refuses", async () => {
    model.requests.length = 0;
    model.answers.push(
      { picks: at(0, 1, 2), refusal: "I cannot help with that." },
      { picks: at(0, 1, 2), refusal: "I cannot help with that." }
    );
    assert.deepEqual(await rank(), { kind: "unavailable" });
    assert.equal(model.requests.length, 2);
  });

  it("leaves the month waiting when an answer does not say which model gave it", async () => {
    model.requests.length = 0;
    model.answers.push({ picks: at(0, 1, 2), model: "" }, { picks: at(0, 1, 2), model: "" });
    assert.deepEqual(await rank(), { kind: "unavailable" });
    assert.equal(model.requests.length, 2);
  });

  it("retries a server error once and ranks on the second answer", async () => {
    model.requests.length = 0;
    model.answers.push({ status: 503 }, { picks: at(0, 1, 2) });
    const outcome = await rank();
    assert.equal(outcome.kind, "ranked");
    assert.equal(model.requests.length, 2);
  });

  it("does not retry a request the API rejects", async () => {
    model.requests.length = 0;
    model.answers.push({ status: 401 });
    assert.deepEqual(await rank(), { kind: "unavailable" });
    assert.equal(model.requests.length, 1);
  });

  it("records the model the API reports, which can differ from the configured name", async () => {
    model.answers.push({ picks: at(0, 1, 2), model: "test-model-20261001" });
    const outcome = await rank();
    assert.ok(outcome.kind === "ranked");
    assert.deepEqual(
      [outcome.modelId, outcome.modelReported],
      ["test-model", "test-model-20261001"]
    );
  });

  it("makes no call when the run's time budget cannot cover an attempt", async () => {
    model.requests.length = 0;
    model.answers.push({ picks: at(0, 1, 2) });
    const outcome = await rankMonthNotes(notes, config(), { deadlineAt: Date.now() + 1_000 });
    assert.deepEqual(outcome, { kind: "out_of_time" });
    assert.equal(model.requests.length, 0);
    model.answers.length = 0;
  });

  it("makes no call without a key", async () => {
    model.requests.length = 0;
    assert.deepEqual(await rank({ openrouterApiKey: null }), { kind: "not_configured" });
    assert.equal(model.requests.length, 0);
  });

  it("makes no call without a configured model, and reports it as not configured", async () => {
    model.requests.length = 0;
    assert.deepEqual(await rank({ modelId: null }), { kind: "not_configured" });
    assert.equal(model.requests.length, 0);
  });

  it("changes the prompt version with any of the parts that shape an answer", () => {
    const parts = promptIdentityParts();
    assert.equal(promptVersionOf(parts), WHATS_NEW_PROMPT_VERSION);
    // A different request shape, token limit, or answer rule (a cap or a bar that behaves otherwise) restarts the count.
    const changed = [
      { ...parts, request: { ...parts.request, path: "other/path" } },
      { ...parts, maxTokens: parts.maxTokens + 1 },
      { ...parts, answerRules: [parts.answerRules[0]!.slice(0, -1), parts.answerRules[1]!] },
      { ...parts, answerRules: [parts.answerRules[0]!, parts.answerRules[0]!] },
    ];
    for (const other of changed) assert.notEqual(promptVersionOf(other), WHATS_NEW_PROMPT_VERSION);
    // The sample answers are read through the real cap and bar: six of eight, and none of two.
    assert.deepEqual(
      parts.answerRules.map((picks) => picks.length),
      [6, 0]
    );
  });
});
