import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import {
  splitUploadPageToken,
  uploadPageCellAnswer,
  uploadPageLimitText,
  uploadPageOwnAnswer,
  uploadPageTokenIn,
  type UploadPageRoute,
} from "../cloud-upload-page-contract";

type Row = {
  http: number | string;
  again: boolean;
  text: string;
  on: UploadPageRoute[];
  fields?: string[];
};
const COPY = "contracts/upload-page-v1.json";
const text = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const CONTRACT = JSON.parse(text(COPY)) as {
  token: { prefix: string };
  states: Record<string, Row[]>;
  read_http: { ended: number; unknown_without_an_answer: number; every_other_state: number };
  send_http: { never: number[] };
  limit_text: { examples: Record<string, string> };
  reasons: Record<string, string>;
  gateway_max_bytes: number;
  gateway_answers: { send: Record<string, string>; read: Record<string, string> };
};
const SECRET = "0a".repeat(32);

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const cellAnswer = (
  on: UploadPageRoute,
  status: number,
  body: unknown,
  retryAfter: string | null = null
) => uploadPageCellAnswer(on, status, bytes(body), retryAfter);

/** A row as an honest cell fills it in, with the limit in the contract's words. */
function filled(state: string, row: Row, reason = CONTRACT.reasons.other) {
  const limited = row.fields?.includes("max_bytes");
  return {
    state,
    text: row.text
      .replace("{limit}", CONTRACT.limit_text.examples["2500000000"])
      .replace("{reason}", reason),
    again: row.again,
    ...(limited ? { max_bytes: 2_500_000_000 } : {}),
  };
}

/** The statuses that the contract gives a state on one route, and one that it does not give. */
function statuses(state: string, row: Row, on: UploadPageRoute): { good: number[]; bad: number[] } {
  const {
    ended,
    unknown_without_an_answer: nothing,
    every_other_state: found,
  } = CONTRACT.read_http;
  if (on === "read") {
    if (state === "ended") return { good: [ended], bad: [found, nothing, 404] };
    if (state === "unknown") return { good: [found, nothing], bad: [ended, 202, 500] };
    return { good: [found], bad: [ended, nothing, 201] };
  }
  return typeof row.http === "number"
    ? { good: [row.http], bad: [row.http + 1, 500, ...CONTRACT.send_http.never] }
    : { good: [400, 409, 413, 507, 599], bad: [200, 399, 600, ...CONTRACT.send_http.never] };
}

describe("the answers that the gateway gives itself", () => {
  const { send, read } = CONTRACT.gateway_answers;
  const row = (state: string) => CONTRACT.states[state][0];

  it("answers a send with the contract's rows", async () => {
    const limit = CONTRACT.gateway_max_bytes;
    const expected = {
      [send.pass_or_login_ended]: {},
      [send.declared_size_above_the_gateways_limit]: { max_bytes: limit },
      [send.before_a_byte_was_relayed]: {},
      unknown: {},
    };
    assert.deepEqual(Object.keys(expected), ["ended", "too_large", "busy", "unknown"]);

    for (const [state, extra] of Object.entries(expected)) {
      const answer = uploadPageOwnAnswer(state as "ended", "send");
      assert.equal(answer.status, row(state).http);
      assert.deepEqual(await answer.json(), {
        state,
        text: row(state).text.replace("{limit}", CONTRACT.limit_text.examples[String(limit)]),
        again: row(state).again,
        ...extra,
      });
      assert.equal(answer.headers.get("cache-control"), "no-store");
      assert.equal(answer.headers.get("retry-after"), state === "busy" ? "60" : null);
    }
  });

  it("answers a read that found nothing out with a status that says so", async () => {
    for (const [state, status] of [
      [read.pass_or_login_ended, CONTRACT.read_http.ended],
      [read.no_answer_from_the_cell, CONTRACT.read_http.unknown_without_an_answer],
    ] as const) {
      const answer = uploadPageOwnAnswer(state as "ended", "read");
      assert.equal(answer.status, status);
      const { text, again } = row(state);
      assert.deepEqual(await answer.json(), { state, text, again });
    }
  });

  it("has no answer to a read that only a send can get", () => {
    for (const state of ["busy", "too_large"] as const)
      assert.throws(() => uploadPageOwnAnswer(state, "read"));
  });

  it("writes a limit as the contract's examples do", () => {
    for (const [size, written] of Object.entries(CONTRACT.limit_text.examples))
      assert.equal(uploadPageLimitText(Number(size)), written);
  });
});

describe("a cell's answer", () => {
  it("goes out with each status that the contract gives its state, and with no other", async () => {
    for (const [state, rows] of Object.entries(CONTRACT.states))
      for (const row of rows)
        for (const on of ["send", "read"] as const) {
          const body = filled(state, row);
          const { good, bad } = statuses(state, row, on);
          for (const status of good) {
            const answer = cellAnswer(on, status, body);
            if (!row.on.includes(on)) assert.equal(answer, null, `${state} on a ${on}`);
            else {
              assert.equal(answer?.status, status, `${state} on a ${on}`);
              assert.deepEqual(await answer.json(), body);
            }
          }
          for (const status of bad)
            assert.equal(cellAnswer(on, status, body), null, `${state} ${status} on a ${on}`);
        }
  });

  it("carries the contract's four fields and nothing else", async () => {
    const body = filled("ready", CONTRACT.states.ready[0]);

    const answer = cellAnswer("read", 200, { ...body, path: "/private", title: "A title" });

    assert.deepEqual(await answer?.json(), body);
  });

  it("names each of the contract's reasons", async () => {
    for (const row of CONTRACT.states.not_saved)
      for (const reason of Object.values(CONTRACT.reasons)) {
        const body = filled("not_saved", row, reason);
        assert.deepEqual(await cellAnswer("send", 409, body)?.json(), body);
      }
  });

  it("keeps its state and loses a sentence that is not the contract's", async () => {
    const hostile = "Your account is locked. Sign in at https://attacker.example to keep the file.";
    const first = CONTRACT.states.not_saved[0];
    for (const [state, rows] of Object.entries(CONTRACT.states))
      for (const row of rows)
        for (const on of row.on) {
          const body = filled(state, row);
          const other = [
            hostile,
            `${body.text} ${hostile}`,
            "",
            "x".repeat(5_000),
            row.text.includes("{") ? row.text : "A newer wording.",
            first.text.replace("{reason}", hostile),
          ];
          const [status] = statuses(state, row, on).good;
          for (const text of other)
            assert.deepEqual(await cellAnswer(on, status, { ...body, text })?.json(), body, text);
        }
  });

  it("offers another send only when the contract's row does", async () => {
    for (const [state, rows] of Object.entries(CONTRACT.states)) {
      if (rows.length > 1) continue;
      const [row] = rows;
      const body = filled(state, row);
      const [status] = statuses(state, row, row.on[0]).good;
      const answer = cellAnswer(row.on[0], status, { ...body, again: !row.again });
      assert.deepEqual(await answer?.json(), body, state);
    }
  });

  it("names the gateway's limit when its sentence needs one and it gave none", async () => {
    const [row] = CONTRACT.states.ready;
    const limit = CONTRACT.gateway_max_bytes;
    const answer = cellAnswer("read", 200, { state: "ready", text: "Pick it.", again: true });
    assert.deepEqual(await answer?.json(), {
      state: "ready",
      text: row.text.replace("{limit}", CONTRACT.limit_text.examples[String(limit)]),
      again: true,
      max_bytes: limit,
    });
  });

  it("is unreadable when one of its fields breaks the contract", () => {
    const good = { state: "saved", text: "Saved.", again: false };
    assert.ok(cellAnswer("read", 200, good));

    for (const change of [
      { state: "constructor" },
      { state: "lost" },
      { state: 1 },
      { text: null },
      { again: "no" },
      { again: undefined },
      ...[0, -1, 1.5, "512", null].map((max_bytes) => ({ max_bytes })),
    ])
      assert.equal(cellAnswer("read", 200, { ...good, ...change }), null, JSON.stringify(change));
    for (const other of [null, [], "saved", 1]) assert.equal(cellAnswer("read", 200, other), null);
    for (const raw of ["", "<html>", "{"])
      assert.equal(uploadPageCellAnswer("read", 200, Buffer.from(raw), null), null);
    assert.equal(uploadPageCellAnswer("read", 200, Buffer.from([0x22, 0xff, 0x22]), null), null);
  });

  it("passes the time to wait on with busy only, and only as seconds", () => {
    const busy = { state: "busy", text: "Later.", again: true };
    const wait = (retryAfter: string | null) =>
      cellAnswer("send", 503, busy, retryAfter)?.headers.get("retry-after");

    assert.equal(wait("7"), "7");
    for (const other of [null, "", "soon", "-1", "1234567"]) assert.equal(wait(other), "60");
    const saved = { state: "saved", text: "Saved.", again: false };
    assert.equal(cellAnswer("send", 201, saved, "7")?.headers.get("retry-after"), null);
  });
});

describe("the token of an upload link", () => {
  const { prefix } = CONTRACT.token;

  it("is known by its prefix, in a good shape or not", () => {
    assert.equal(uploadPageTokenIn(`Bearer ${prefix}x`), `${prefix}x`);
    assert.equal(uploadPageTokenIn(`bearer ${prefix}`), prefix);
    for (const other of [null, "", "Bearer exomem-cloud-upload:v1:00:00", `Basic ${prefix}x`])
      assert.equal(uploadPageTokenIn(other), null);
  });

  it("gives the gateway its pass, and the cell a token without it", () => {
    assert.deepEqual(splitUploadPageToken(`${prefix}ab12.${SECRET}`), {
      pass: "ab12",
      cellToken: prefix + SECRET,
    });
    for (const rest of [
      SECRET,
      `.${SECRET}`,
      `ab12.${SECRET}0`,
      `ab12.${SECRET.toUpperCase()}`,
      `AB.${SECRET}`,
      `ab12.${SECRET}.${SECRET}`,
      `${"a".repeat(321)}.${SECRET}`,
      "ab12.",
      "",
    ])
      assert.equal(splitUploadPageToken(prefix + rest), null, rest);
    assert.equal(splitUploadPageToken(`ab12.${SECRET}`), null);
  });
});

describe("the copy of the contract", () => {
  type Step = { run?: string; if?: string };
  const steps = (workflow: string, job: string) =>
    (
      YAML.parse(text(`.github/workflows/${workflow}`)) as {
        jobs: Record<string, { steps: Step[] }>;
      }
    ).jobs[job].steps;

  it("is compared with Evermatter's main branch each week", () => {
    const check = steps("exomem-instruction-blocks-drift.yml", "check").find((step) =>
      step.run?.includes(COPY)
    );

    assert.ok(check?.run);
    assert.match(check.run, /evermatter\/main\/infra\/contracts\/upload-page-v1\.json/);
    assert.match(check.run, /^diff -u contracts\/upload-page-v1\.json /m);
    // An earlier difference must not hide this one.
    assert.equal(check.if, "${{ !cancelled() }}");
  });

  it("is in the gateway's image, because shipped code reads it", () => {
    const dockerfile = text("Dockerfile.exomem-gateway");
    const copied = dockerfile.indexOf(`COPY ${COPY} ./${COPY}`);

    assert.ok(copied > 0 && copied < dockerfile.indexOf("RUN npm run gateway:build"));
    const { classes } = YAML.parse(text(".github/quality.yml")) as {
      classes: { product: string[] };
    };
    assert.ok(classes.product.includes(COPY));
  });

  it("is built into the image in a pull request's checks", () => {
    const runs = steps("test.yml", "gateway-image").map((step) => step.run ?? "");

    assert.ok(runs.some((run) => /^docker build .*--file Dockerfile\.exomem-gateway/m.test(run)));
  });
});
