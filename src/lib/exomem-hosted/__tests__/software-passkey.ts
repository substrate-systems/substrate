import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** A P-256 credential that answers WebAuthn as a browser would, with a counter it controls. */
export class SoftwarePasskey {
  readonly credentialId = randomBytes(16);
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter = 0;
  userVerified = true;

  constructor(
    private readonly rpId: string,
    private readonly origin: string
  ) {}

  cosePublicKey(): Buffer {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const cose = new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Uint8Array.from(Buffer.from(jwk.x!, "base64url"))],
      [-3, Uint8Array.from(Buffer.from(jwk.y!, "base64url"))],
    ]);
    return Buffer.from(isoCBOR.encode(cose));
  }

  private authenticatorData(extra: Buffer, flags: number): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const rpIdHash = createHash("sha256").update(this.rpId).digest();
    return Buffer.concat([rpIdHash, Buffer.from([flags]), counter, extra]);
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(
      JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false })
    );
  }

  register(options: { challenge: string }) {
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([
      Buffer.alloc(16),
      idLength,
      this.credentialId,
      Uint8Array.from(this.cosePublicKey()),
    ]);
    const authData = this.authenticatorData(attested, 0x01 | (this.userVerified ? 0x04 : 0) | 0x40);
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"],
        ["attStmt", new Map<string, never>()],
        ["authData", Uint8Array.from(authData)],
      ])
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(this.clientData("webauthn.create", options.challenge)),
        attestationObject: b64url(attestationObject),
        transports: ["internal" as const],
      },
    };
  }

  assert(options: { challenge: string }, signingKey: KeyObject = this.keys.privateKey) {
    const authData = this.authenticatorData(Buffer.alloc(0), 0x01 | (this.userVerified ? 0x04 : 0));
    const clientData = this.clientData("webauthn.get", options.challenge);
    const signature = sign(
      "sha256",
      Buffer.concat([authData, createHash("sha256").update(clientData).digest()]),
      signingKey
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
    };
  }
}
