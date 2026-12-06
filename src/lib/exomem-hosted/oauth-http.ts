import { isIP } from "node:net";
import { exomemErrors } from "./errors";

const MAX_OAUTH_FORM_BYTES = 16 * 1024;

const MAX_OAUTH_FORM_FIELDS = 64;

/**
 * `ignoreUnrecognized` drops unknown fields instead of rejecting the request,
 * as RFC 6749 section 3.2 requires of the token endpoint.
 *
 * The caller still decides what the surviving fields must look like, so this
 * cannot admit a request whose recognized fields are wrong. It exists because a
 * client that advertises `private_key_jwt` may send `client_assertion` even
 * after negotiating down to the `none` this server advertises. We do not verify
 * that assertion and must not be read as doing so — it is discarded. The proof
 * that authorizes the exchange is unchanged and unweakened: PKCE S256 binding,
 * a single-use code, and an exact redirect match. No client here can hold a
 * credential, so there is no stronger authentication being downgraded.
 */
export async function readOAuthForm(
  request: Request,
  allowedFields?: readonly string[],
  options?: { ignoreUnrecognized?: boolean }
): Promise<Record<string, string>> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/x-www-form-urlencoded"
  ) {
    throw exomemErrors.invalidRequest();
  }
  const declared = request.headers.get("content-length");
  if (declared) {
    if (!/^\d+$/.test(declared) || Number(declared) > MAX_OAUTH_FORM_BYTES) {
      throw exomemErrors.requestTooLarge();
    }
  }
  if (!request.body) throw exomemErrors.invalidRequest();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_OAUTH_FORM_BYTES) {
      await reader.cancel();
      throw exomemErrors.requestTooLarge();
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw exomemErrors.invalidRequest();
  }
  const form: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [key, value] of params) {
    // Duplicates stay fatal even for dropped fields: a repeated key is the
    // ambiguity used to smuggle a second value past whichever layer reads it.
    if (seen.has(key) || key.length > 128 || value.length > 4096) {
      throw exomemErrors.invalidRequest();
    }
    seen.add(key);
    if (seen.size > MAX_OAUTH_FORM_FIELDS) throw exomemErrors.invalidRequest();
    if (allowedFields && !allowedFields.includes(key)) {
      if (options?.ignoreUnrecognized) continue;
      throw exomemErrors.invalidRequest();
    }
    form[key] = value;
  }
  return form;
}

export function oauthNoStoreHeaders(): HeadersInit {
  return {
    "cache-control": "no-store",
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
  };
}

/**
 * An IPv6 address as its eight lowercase hex pieces, or null for anything else: IPv4, an
 * IPv4-mapped IPv6 address (one IPv4 host) and a string that is not an IP address. Those keep their
 * own key, and have no network prefix.
 */
function ipv6Pieces(address: string): string[] | null {
  if (isIP(address) !== 6) return null;
  let canonical: string;
  try {
    // The URL parser is the IPv6 parser here. It serialises the address as
    // lowercase hex pieces with at most one "::", which the split below expands.
    canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = canonical.split("::") as [string, string | undefined];
  const leading = head ? head.split(":") : [];
  const trailing = tail ? tail.split(":") : [];
  const pieces =
    tail === undefined
      ? leading
      : [...leading, ...Array(8 - leading.length - trailing.length).fill("0"), ...trailing];
  if (pieces.length !== 8) return null;
  if (pieces.slice(0, 5).every((piece) => piece === "0") && pieces[5] === "ffff") return null;
  return pieces;
}

/**
 * The rate-limit key for a client address. One IPv6 host is usually given a
 * whole /64, so a full-address key would hand a single caller 2^64 buckets; an
 * IPv6 address is keyed by its /64 instead. IPv4, an IPv4-mapped IPv6 address
 * (one IPv4 host) and anything that is not an IP address keep their own key.
 */
export function clientNetworkKey(address: string): string {
  const pieces = ipv6Pieces(address);
  return pieces ? `${pieces.slice(0, 4).join(":")}::/64` : address;
}

/**
 * The coarser key that goes with `clientNetworkKey` for a limit on writes: an IPv6 address by its
 * /48, which holds 65,536 /64 keys. A /48 is the largest allocation that is common for one
 * customer; clouds also give separate customers /56 or /64 blocks inside a shared range, so
 * unrelated customers can share a /48 key, and a neighbour that spends it delays that /48's
 * registrations for up to the window. That cost stays inside the /48, and it is the price of
 * bounding a holder of many /64s, so the register route always takes the key. Null for an address
 * that has no such prefix (IPv4, IPv4-mapped, not an address).
 */
export function clientNetworkPrefixKey(address: string): string | null {
  const pieces = ipv6Pieces(address);
  return pieces ? `${pieces.slice(0, 3).join(":")}::/48` : null;
}

/**
 * The network block for a failure budget that is kept per account or email address and network:
 * an IPv4 address by its /24, an IPv4-mapped IPv6 address written with its dotted IPv4 part by
 * that /24, and an IPv6 address by
 * its /48 (`clientNetworkPrefixKey`). Such a key only ever groups a stranger with the person whose
 * budget it is, so a wide block costs that person nothing unless the stranger shares their
 * network, and it raises the number of separate networks a stranger needs. A /24 and a /48 are
 * the common smallest blocks one network owns. Anything that is not an address keeps its own key.
 */
export function clientNetworkBlockKey(address: string): string {
  const prefix = clientNetworkPrefixKey(address);
  if (prefix) return prefix;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ipv4 = mapped ?? (isIP(address) === 4 ? address : null);
  if (!ipv4 || isIP(ipv4) !== 4) return address;
  return `${ipv4.split(".").slice(0, 3).join(".")}.0/24`;
}
