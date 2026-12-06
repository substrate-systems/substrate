import { cookies } from "next/headers";
import { findExomemSessionByDigest } from "@/lib/exomem-hosted/db";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import { EXOMEM_SESSION_COOKIE } from "@/lib/exomem-hosted/sessions";
import {
  EXOMEM_RECOVERY_SESSION_COOKIE,
  resolveRecoveryActor,
} from "@/lib/exomem-hosted/sign-in-factor-cookies";

/**
 * Which session opens Home, read on the server like the factor routes read it: the owner
 * session when its cookie is present, else a recovery session. The tenant ID is what a client
 * derives recovery and contact codes for (decision 6); the security card does not carry it.
 */
export type HomeSession =
  | { kind: "owner"; tenantId: string | null }
  | { kind: "recovery"; tenantId: string }
  | { kind: "none" };

export async function homeSession(): Promise<HomeSession> {
  const store = await cookies();
  const owner = store.get(EXOMEM_SESSION_COOKIE)?.value;
  if (owner) {
    try {
      const digest = tokenDigest(owner);
      const session = digest ? await findExomemSessionByDigest(digest) : null;
      return { kind: "owner", tenantId: session?.tenantId ?? null };
    } catch {
      // Home reads the session again in the browser; only the codes need this ID.
      return { kind: "owner", tenantId: null };
    }
  }
  const recovery = store.get(EXOMEM_RECOVERY_SESSION_COOKIE)?.value;
  if (!recovery) return { kind: "none" };
  try {
    // The recovery actor reads its cookie from a request: this one carries only that cookie.
    const request = new Request("https://home.invalid/exomem/home", {
      headers: { cookie: `${EXOMEM_RECOVERY_SESSION_COOKIE}=${recovery}` },
    });
    const actor = await resolveRecoveryActor(request, { mutation: false });
    return { kind: "recovery", tenantId: actor.tenantId };
  } catch {
    return { kind: "none" };
  }
}
