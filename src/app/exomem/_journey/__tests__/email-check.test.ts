import assert from "node:assert/strict";
import { it } from "node:test";
import { normalizeAccessEmail } from "@/lib/exomem-hosted/access";
import { emailCheckCopy, failureCopy } from "../copy";
import { checkEmail, submitEmail } from "../email-check";

const suggestionFor = (typed: string) => {
  const check = checkEmail(typed);
  assert.ok(check.ok, typed);
  return check.suggestion;
};

it("names what is wrong with an address", () => {
  for (const [typed, message] of [
    ["  ", emailCheckCopy.empty],
    ["somebody", emailCheckCopy.noAt],
    ["@example.com", emailCheckCopy.noName],
    ["somebody@exa@mple.com", emailCheckCopy.manyAts],
    ["somebody@", emailCheckCopy.noDomain],
    ["somebody@example", emailCheckCopy.noEnding],
    ["somebody@example.", emailCheckCopy.noEnding],
    ["somebody@example.c", emailCheckCopy.noEnding],
    ["somebody@example.co.", emailCheckCopy.wrongEnding],
    ["somebody@example.c0m", emailCheckCopy.wrongEnding],
    ["somebody@192.0.2.1", emailCheckCopy.wrongEnding],
    ["some body@example.com", failureCopy.invalidEmail],
    ["somebody@exam ple.com", failureCopy.invalidEmail],
    ["somebody@example..com", failureCopy.invalidEmail],
    // The server refuses these too.
    ["some`body@example.com", failureCopy.invalidEmail],
    ["somebody@exam'ple.com", failureCopy.invalidEmail],
    [`${"a".repeat(243)}@example.com`, failureCopy.invalidEmail],
  ])
    assert.deepEqual(checkEmail(typed), { ok: false, message }, typed);
});

// The page gets these letters as they are in some browsers and as xn-- in others.
it("accepts an address at any kind of domain, with letters outside a-z too", () => {
  for (const typed of [
    " somebody@example.com ",
    "some.body+tag@mail.example.co.uk",
    `${"a".repeat(242)}@example.com`,
    "o-body_1@example.museum",
    "o'body@example.com",
    "some&body@example.com",
    "somebody@õun.example",
    "somebody@bücher.example",
    "somebody@xn--bcher-kva.example",
    "somebody@example.õü",
    "somebody@example.xn--p1ai",
  ])
    assert.equal(suggestionFor(typed), undefined, typed);
});

// The page would otherwise send somebody on to a refusal that it cannot explain.
it("lets no letter before the @ through that the server refuses", () => {
  const taken = Array.from({ length: 94 }, (_, place) => String.fromCharCode(33 + place))
    .map((letter) => `some${letter}body@example.com`)
    .filter((email) => checkEmail(email).ok);
  assert.ok(taken.length > 62);
  for (const email of taken) assert.equal(normalizeAccessEmail(email), email.toLowerCase());
});

it("suggests the address that was probably meant", () => {
  for (const [typed, meant] of [
    ["Somebody@Gmial.com", "Somebody@gmail.com"],
    ["somebody@gmail.co", "somebody@gmail.com"],
    ["somebody@hotmal.cm", "somebody@hotmail.com"],
    ["somebody@example.con", "somebody@example.com"],
    ["somebody@bücher.vom", "somebody@bücher.com"],
  ])
    assert.equal(suggestionFor(typed), meant);
  // A real ending of its own.
  assert.equal(suggestionFor("somebody@example.cm"), undefined);
});

it("a suggestion holds back the first submit of that address only", () => {
  assert.equal(submitEmail("somebody@example", undefined), "refuse");
  assert.equal(submitEmail("somebody@example.com", undefined), "send");
  assert.equal(submitEmail("somebody@example.con", undefined), "hold");
  assert.equal(submitEmail("somebody@example.con", "somebody@example.con"), "send");
  assert.equal(submitEmail("else@example.con", "somebody@example.con"), "hold");
});
