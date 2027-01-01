import { cookies } from "next/headers";
import {
  RECOVERY_SESSION_COOKIE,
  renamedValue,
  SESSION_COOKIE,
} from "@/lib/exomem-hosted/renamed-cookies";
import { resolveExomemSession } from "@/lib/exomem-hosted/sessions";
import { resolveRecoveryActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";

/**
 * Which session opens Home, read on the server like the factor routes read it: the owner
 * session when its cookie resolves to a live row, else a live recovery session. The pages read
 * the account ID that codes are derived for (decision 6) from the factors route, not from here.
 */
export type HomeSession =
  | { kind: "owner"; tenantId: string }
  | { kind: "recovery" }
  | { kind: "none" };

export async function homeSession(): Promise<HomeSession> {
  const store = await cookies();
  const owner = renamedValue(SESSION_COOKIE, (name) => store.get(name)?.value);
  if (owner) {
    // A cookie's presence is not enough: a recovery revoked the owner sessions, so a stale cookie
    // must not hide a live recovery session behind a dead owner path for its remaining days.
    try {
      const { tenantId } = await resolveExomemSession(
        new Request("https://home.invalid/exomem/home", {
          headers: { cookie: `${SESSION_COOKIE.name}=${owner}` },
        })
      );
      return { kind: "owner", tenantId };
    } catch {
      // falls through to the recovery session
    }
  }
  const recovery = store.get(RECOVERY_SESSION_COOKIE.name)?.value;
  if (!recovery) return { kind: "none" };
  try {
    // The recovery actor reads its cookie from a request: this one carries only that cookie.
    const request = new Request("https://home.invalid/exomem/home", {
      headers: { cookie: `${RECOVERY_SESSION_COOKIE.name}=${recovery}` },
    });
    await resolveRecoveryActor(request, { mutation: false });
    return { kind: "recovery" };
  } catch {
    return { kind: "none" };
  }
}
