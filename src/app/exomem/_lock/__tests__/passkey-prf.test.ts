import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { base64url } from "../lock-format";
import { requestOptionsWithPrfBytes, stripPrf } from "../passkey-prf";

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bufferBytes(value: unknown): number[] {
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  throw new Error("not bytes");
}

describe("tenant-lock passkey PRF request conversion", () => {
  it("converts every evalByCredential input to bytes and never carries second", () => {
    const first = Uint8Array.from({ length: 60 }, (_, index) => index);
    const second = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
    const options = {
      challenge: "Y2hhbGxlbmdl",
      rpId: "app.example.test",
      allowCredentials: [{ id: "Y3JlZGVudGlhbA", type: "public-key", transports: ["internal"] }],
      userVerification: "required",
      extensions: {
        prf: {
          evalByCredential: {
            Y3JlZGVudGlhbA: { first: base64url(first), second: base64url(second) },
          },
        },
      },
    } as unknown as PublicKeyCredentialRequestOptionsJSON;

    const converted = requestOptionsWithPrfBytes(options);
    assert.deepEqual(bufferBytes(converted.challenge), Array.from(bytes("challenge")));
    assert.deepEqual(bufferBytes(converted.allowCredentials![0]!.id), Array.from(bytes("credential")));
    const prf = converted.extensions?.prf?.evalByCredential?.Y3JlZGVudGlhbA;
    assert.deepEqual(bufferBytes(prf!.first), Array.from(first));
    assert.equal(Object.hasOwn(prf!, "second"), false);
  });

  it("uses one byte eval input for an enrolment ceremony without copying server extension text", () => {
    const input = Uint8Array.from({ length: 60 }, (_, index) => 0xa0 + (index % 16));
    const options = {
      challenge: "Y2hhbGxlbmdl",
      allowCredentials: [{ id: "Y3JlZGVudGlhbA", type: "public-key" }],
      extensions: { appid: "https://unused.example" },
    } as unknown as PublicKeyCredentialRequestOptionsJSON;

    const converted = requestOptionsWithPrfBytes(options, input);
    assert.deepEqual(bufferBytes(converted.extensions!.prf!.eval!.first), Array.from(input));
    assert.equal(Object.hasOwn(converted.extensions!.prf!.eval!, "second"), false);
    assert.equal(converted.extensions!.appid, "https://unused.example");
  });
});

describe("stripPrf", () => {
  it("removes the PRF tree so no output bytes are serialized in the posted assertion", () => {
    const output = Uint8Array.from({ length: 32 }, (_, index) => index * 3);
    const outputText = base64url(output);
    const response = {
      id: "Y3JlZGVudGlhbA",
      rawId: "Y3JlZGVudGlhbA",
      response: {
        authenticatorData: "YXV0aA",
        clientDataJSON: "Y2xpZW50",
        signature: "c2ln",
      },
      type: "public-key",
      clientExtensionResults: {
        prf: { results: { first: outputText } },
        appid: true,
      },
    } as unknown as AuthenticationResponseJSON;

    const stripped = stripPrf(response);
    assert.equal(Object.hasOwn(stripped.clientExtensionResults, "prf"), false);
    assert.equal((stripped.clientExtensionResults as { appid?: boolean }).appid, true);
    assert.equal(JSON.stringify(stripped).includes(outputText), false);
  });
});
