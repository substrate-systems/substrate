import { themeBindingFromCsrfToken } from "@/lib/exomem/theme-binding";
import { pruneExomemThemeSnapshots, refreshExomemThemeSnapshot } from "./theme-snapshot";
import { NextResponse } from "next/server";
import { OWNER_SIGN_IN_TTL_MS } from "@/lib/exomem/access-limits";
import {
  findExomemSessionByDigest,
  revokeExomemSession,
  rotateExomemSessionAtomic,
  type ExomemSessionRow,
} from "./db";
import type { CookieMove } from "./cookie-path-move";
import { exomemErrors } from "./errors";
import {
  apiPrefixOf,
  API_PREFIX,
  clearRenamedCookie,
  CSRF_COOKIE,
  CSRF_HEADER,
  MAGIC_CHALLENGE_COOKIE,
  renamedValue,
  SESSION_COOKIE,
  setRenamedCookie,
} from "./renamed-cookies";
import {
  constantTimeSecretEqual,
  digestSecret,
  generateExternalToken,
  tokenDigest,
  type RandomBytesSource,
} from "./security";

export const EXOMEM_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SessionMaterial = {
  sessionToken: string;
  sessionDigest: Buffer;
  csrfToken: string;
  csrfDigest: Buffer;
  expiresAt: Date;
};

export type MagicLinkChallengeMaterial = {
  challengeToken: string;
  challengeDigest: Buffer;
  expiresAt: Date;
};

export function mintMagicLinkChallenge(
  input: { now?: Date; randomBytes?: RandomBytesSource } = {}
): MagicLinkChallengeMaterial {
  const now = input.now ?? new Date();
  const challengeToken = generateExternalToken(input.randomBytes);
  return {
    challengeToken,
    challengeDigest: digestSecret(challengeToken),
    expiresAt: new Date(now.getTime() + OWNER_SIGN_IN_TTL_MS),
  };
}

export function mintSessionMaterial(
  input: {
    now?: Date;
    randomBytes?: RandomBytesSource;
  } = {}
): SessionMaterial {
  const now = input.now ?? new Date();
  const sessionToken = generateExternalToken(input.randomBytes);
  const csrfToken = generateExternalToken(input.randomBytes);
  return {
    sessionToken,
    sessionDigest: digestSecret(sessionToken),
    csrfToken,
    csrfDigest: digestSecret(csrfToken),
    expiresAt: new Date(now.getTime() + EXOMEM_SESSION_TTL_MS),
  };
}

export function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim() || null;
    }
  }
  return null;
}

export function magicLinkChallengeFromRequest(request: Request): string | null {
  return renamedValue(MAGIC_CHALLENGE_COOKIE, (name) => cookieValue(request, name));
}

// The challenge goes only to the code route, under the API prefix the request came in on.
const MAGIC_LINK_PATH = "/access/magic-link";

export function applyMagicLinkChallengeCookie(
  response: NextResponse,
  material: MagicLinkChallengeMaterial,
  request: Request
): void {
  setRenamedCookie(
    response,
    MAGIC_CHALLENGE_COOKIE,
    material.challengeToken,
    {
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: `${apiPrefixOf(request)}${MAGIC_LINK_PATH}`,
      expires: material.expiresAt,
      maxAge: Math.floor(OWNER_SIGN_IN_TTL_MS / 1000),
      httpOnly: true,
    },
    `${API_PREFIX.legacy}${MAGIC_LINK_PATH}`
  );
}

export function clearMagicLinkChallengeCookie(response: NextResponse, request: Request): void {
  clearRenamedCookie(
    response,
    MAGIC_CHALLENGE_COOKIE,
    {
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: `${apiPrefixOf(request)}${MAGIC_LINK_PATH}`,
      httpOnly: true,
    },
    `${API_PREFIX.legacy}${MAGIC_LINK_PATH}`
  );
}

/**
 * Moves a challenge cookie set under the former prefix. The cookie does not carry its expiry, so it
 * gets the full sign-in lifetime again; the code it answers still expires on the server's clock.
 */
export const MAGIC_CHALLENGE_COOKIE_MOVE: CookieMove = {
  renamed: MAGIC_CHALLENGE_COOKIE,
  legacyPath: `${API_PREFIX.legacy}${MAGIC_LINK_PATH}`,
  next: (value) =>
    tokenDigest(value)
      ? {
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          path: `${API_PREFIX.name}${MAGIC_LINK_PATH}`,
          maxAge: Math.floor(OWNER_SIGN_IN_TTL_MS / 1000),
          httpOnly: true,
        }
      : null,
};

export type ExomemSessionContext = ExomemSessionRow;

/**
 * Login/token redemption sets authentication cookies, so it needs an origin
 * check even though there is no pre-existing CSRF cookie to validate. Requiring
 * JSON also prevents a cross-site HTML form from smuggling a token as
 * `text/plain` and swapping the victim browser into the attacker's tenant.
 */
export function validatePublicAccessRequest(request: Request): void {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (contentType !== "application/json" || !origin || !host) {
    throw exomemErrors.csrfRejected();
  }
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw exomemErrors.csrfRejected();
  }
  if (
    !["http:", "https:"].includes(originUrl.protocol) ||
    originUrl.host.toLowerCase() !== host.toLowerCase()
  ) {
    throw exomemErrors.csrfRejected();
  }
}

export async function resolveExomemSession(
  request: Request,
  dependencies: {
    findSession?: typeof findExomemSessionByDigest;
  } = {}
): Promise<ExomemSessionContext> {
  const sessionToken = renamedValue(SESSION_COOKIE, (name) => cookieValue(request, name));
  if (!sessionToken) throw exomemErrors.sessionInvalid();
  const digest = tokenDigest(sessionToken);
  if (!digest) throw exomemErrors.sessionInvalid();
  const session = await (dependencies.findSession ?? findExomemSessionByDigest)(digest);
  if (!session) throw exomemErrors.sessionInvalid();
  return session;
}

/** The same-origin half of the mutation guard: an Origin header that names this host. */
export function validateSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!origin || !host) throw exomemErrors.csrfRejected();
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw exomemErrors.csrfRejected();
  }
  if (
    !["http:", "https:"].includes(originUrl.protocol) ||
    originUrl.host.toLowerCase() !== host.toLowerCase()
  ) {
    throw exomemErrors.csrfRejected();
  }
}

export function validateMutationRequest(
  request: Request,
  session: Pick<ExomemSessionRow, "csrfDigest">
): void {
  validateSameOrigin(request);
  // Double submit: the header must carry the value of the cookie read here, the current name first.
  const csrfCookie = renamedValue(CSRF_COOKIE, (name) => cookieValue(request, name));
  const csrfHeader = renamedValue(CSRF_HEADER, (name) => request.headers.get(name));
  if (
    !csrfCookie ||
    !csrfHeader ||
    !constantTimeSecretEqual(csrfCookie, csrfHeader) ||
    !constantTimeSecretEqual(
      digestSecret(csrfCookie).toString("base64url"),
      Buffer.from(session.csrfDigest).toString("base64url")
    )
  ) {
    throw exomemErrors.csrfRejected();
  }
}

export async function applySessionCookies(
  response: NextResponse,
  material: Pick<SessionMaterial, "sessionToken" | "csrfToken" | "expiresAt">,
  request?: Request,
  now: Date = new Date()
): Promise<void> {
  const common = {
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    expires: material.expiresAt,
    // Browsers prefer Max-Age to Expires, so it must end with the session row,
    // including a session capped earlier than the usual seven days.
    maxAge: Math.max(0, Math.floor((material.expiresAt.getTime() - now.getTime()) / 1000)),
  };
  const carried = (name: string) => (request ? cookieValue(request, name) !== null : false);
  setRenamedCookie(
    response,
    SESSION_COOKIE,
    material.sessionToken,
    { ...common, httpOnly: true },
    carried(SESSION_COOKIE.legacy)
  );
  setRenamedCookie(
    response,
    CSRF_COOKIE,
    material.csrfToken,
    { ...common, httpOnly: false },
    carried(CSRF_COOKIE.legacy)
  );
  pruneExomemThemeSnapshots(response, request, themeBindingFromCsrfToken(material.csrfToken));
  await refreshExomemThemeSnapshot(response, material.sessionToken, material.csrfToken);
}

export function clearSessionCookies(response: NextResponse, request?: Request): void {
  const common = {
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: 0,
  };
  clearRenamedCookie(response, SESSION_COOKIE, { ...common, httpOnly: true });
  clearRenamedCookie(response, CSRF_COOKIE, { ...common, httpOnly: false });
  pruneExomemThemeSnapshots(response, request);
}

export async function revokeResolvedSession(
  session: Pick<ExomemSessionContext, "id">,
  revoke: typeof revokeExomemSession = revokeExomemSession
): Promise<void> {
  await revoke(session.id);
}

export async function rotateResolvedSession(
  session: ExomemSessionContext,
  options: {
    now?: Date;
    randomBytes?: RandomBytesSource;
    rotate?: typeof rotateExomemSessionAtomic;
  } = {}
): Promise<SessionMaterial> {
  const material = mintSessionMaterial(options);
  if (session.reviewerCredentialId) {
    material.expiresAt = new Date(
      Math.min(material.expiresAt.getTime(), new Date(session.expiresAt).getTime())
    );
  }
  const row = await (options.rotate ?? rotateExomemSessionAtomic)({
    sessionId: session.id,
    sessionDigest: material.sessionDigest,
    csrfDigest: material.csrfDigest,
    expiresAt: material.expiresAt,
  });
  if (!row) throw exomemErrors.sessionInvalid();
  return material;
}
