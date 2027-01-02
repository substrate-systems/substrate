import { exomemErrors } from "./errors";
import { parseExomemPublicBaseUrl } from "./public-origin";

/**
 * The sign-in factor settings, read in one place (design decisions 1, 5 and 14):
 *
 * - `EXOMEM_SIGN_IN_FACTORS`: `on` offers passkey sign-in on the email step, the recommendation
 *   and first-factor enrolment. Tenant IDs, comma-separated, turn it on for those accounts alone:
 *   `signInFactorSettingsFor` answers for one of them, and the email step, which knows no account
 *   yet, offers a passkey only on the trial address. Anything else is `off`. An account that holds
 *   a factor or is pending enrolment keeps every rule whatever the switch says.
 * - `EXOMEM_PASSKEY_RP_ID`: the relying party ID, `evermatter.ai` in production. Never derived from
 *   a host: a changed RP ID orphans every passkey.
 * - `EXOMEM_PASSKEY_ORIGINS`: the origins a WebAuthn response may name, comma-separated. Unset, it
 *   is the public base origin alone. The server never trusts the `Host` header.
 * - `EXOMEM_TOTP_SEED_KEYS`: the authenticator-app key ring, `id:key` pairs comma-separated, each
 *   key 32 bytes in base64url. The first encrypts; every one decrypts, so a key can rotate.
 * - `EXOMEM_SIGN_IN_RESET`: `on` lets a pending sign-in start or finish the seven-day notified
 *   reset (change `add-sign-in-reset`). Anything else refuses both, while a reset that already
 *   waits keeps its cancels, its notices and its triggers.
 */

type Env = Record<string, string | undefined>;

export type SignInFactorSettings = {
  /** The switch: true only for `on`, or for an account that it names. */
  factorsOn: boolean;
  /** True for `on`, and while the switch names any account: a passkey can then sign in on its own. */
  passkeySignIn: boolean;
  /** The RP ID, or null when passkeys are not configured. */
  rpId: string | null;
  expectedOrigins: string[];
  /** True while the public base origin's host is the RP ID or one of its subdomains. */
  passkeysOffered: boolean;
  /** The sign-in reset's switch: true only for `on`. */
  resetOn: boolean;
};

// A DNS name in lowercase letters, digits, hyphens and dots: the shape of an RP ID (WebAuthn §5.1.3).
const RP_ID_SHAPE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function hostUnderRpId(host: string, rpId: string): boolean {
  return host === rpId || host.endsWith(`.${rpId}`);
}

function parseOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw exomemErrors.signInFactorConfigurationInvalid();
  }
  const local = url.hostname === "localhost";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw exomemErrors.signInFactorConfigurationInvalid();
  }
  return url.origin;
}

const TENANT_ID_SHAPE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** The accounts that the switch names. A word that is no tenant ID names none. */
function namedAccounts(env: Env): string[] {
  return (env.EXOMEM_SIGN_IN_FACTORS ?? "")
    .toLowerCase()
    .split(",")
    .map((item) => item.trim())
    .filter((item) => TENANT_ID_SHAPE.test(item));
}

/** The settings for a signed-in account: the switch is on for it alone when it is named. */
export function signInFactorSettingsFor(tenantId: string, env: Env = process.env): SignInFactorSettings {
  const settings = signInFactorSettings(env);
  return { ...settings, factorsOn: settings.factorsOn || namedAccounts(env).includes(tenantId.toLowerCase()) };
}

/** The settings for everyone. Where an account is known, `signInFactorSettingsFor` answers for it. */
export function signInFactorSettings(env: Env = process.env): SignInFactorSettings {
  const factorsOn = env.EXOMEM_SIGN_IN_FACTORS?.trim() === "on";
  const rawRpId = env.EXOMEM_PASSKEY_RP_ID?.trim().toLowerCase() || null;
  if (rawRpId !== null && !RP_ID_SHAPE.test(rawRpId)) throw exomemErrors.signInFactorConfigurationInvalid();
  const base = new URL(parseExomemPublicBaseUrl(env.EXOMEM_PUBLIC_BASE_URL, env.NODE_ENV as typeof process.env.NODE_ENV));
  const expectedOrigins = env.EXOMEM_PASSKEY_ORIGINS?.trim()
    ? env.EXOMEM_PASSKEY_ORIGINS.split(",").filter((item) => item.trim()).map(parseOrigin)
    : [base.origin];
  return {
    factorsOn,
    passkeySignIn: factorsOn || namedAccounts(env).length > 0,
    rpId: rawRpId,
    expectedOrigins,
    passkeysOffered: rawRpId !== null && hostUnderRpId(base.hostname.toLowerCase(), rawRpId),
    resetOn: env.EXOMEM_SIGN_IN_RESET?.trim() === "on",
  };
}

export type TotpSeedKeyRing = {
  /** The key ID that new envelopes use. */
  currentId: string;
  keys: ReadonlyMap<string, Buffer>;
};

// A key ID is a short token of the ring's own format, never shown to anyone.
const KEY_ID_SHAPE = /^[A-Za-z0-9_-]{1,32}$/;

export function totpSeedKeyRing(env: Env = process.env): TotpSeedKeyRing {
  const raw = env.EXOMEM_TOTP_SEED_KEYS?.trim();
  if (!raw) throw exomemErrors.signInFactorConfigurationInvalid();
  const keys = new Map<string, Buffer>();
  let currentId: string | null = null;
  for (const entry of raw.split(",")) {
    const [id, encoded, ...rest] = entry.trim().split(":");
    if (!id || !encoded || rest.length > 0 || !KEY_ID_SHAPE.test(id) || keys.has(id)) {
      throw exomemErrors.signInFactorConfigurationInvalid();
    }
    const key = Buffer.from(encoded, "base64url");
    if (key.length !== 32 || key.toString("base64url") !== encoded) {
      throw exomemErrors.signInFactorConfigurationInvalid();
    }
    keys.set(id, key);
    currentId ??= id;
  }
  return { currentId: currentId!, keys };
}
