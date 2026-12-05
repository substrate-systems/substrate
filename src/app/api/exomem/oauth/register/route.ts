import { NextResponse } from "next/server";
import { readBoundedJsonRequest } from "@/lib/exomem-hosted/http";
import { validateGenericClientRegistration } from "@/lib/exomem-hosted/oauth-client-admission";
import {
  clientNetworkKey,
  clientNetworkPrefixKey,
  oauthNoStoreHeaders,
} from "@/lib/exomem-hosted/oauth-http";
import {
  genericClientLaneEnabled,
  genericPartitionUnderPressure,
  registerGenericMcpClient,
} from "@/lib/exomem-hosted/oauth-store";
import {
  clientAddressKey,
  EXOMEM_RATE_LIMITS,
  exomemRateLimitResetSeconds,
  takeExomemRateLimit,
  type ExomemRateLimitRule,
} from "@/lib/exomem-hosted/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_REGISTRATION_BODY_BYTES = 16 * 1024;

type RegisterRejectionStage =
  | "rate_limit"
  | "request"
  | "registration"
  | "partition_full"
  | "unhandled";

// The sweep that frees slots in a full partition runs every minute, so a retry sooner finds nothing.
const FULL_PARTITION_RETRY_AFTER_SECONDS = 60;

/**
 * The one answer to every refusal but the two that say "busy" while the lane is enabled
 * (`busy`): a disabled lane, a malformed or unsafe request and a storage failure all look like a
 * route that does not exist. A difference between any two of them would tell an anonymous caller
 * whether the lane is enabled.
 */
function refused(stage: RegisterRejectionStage): NextResponse {
  // The stage is for the operator; no request value is logged.
  console.error({ event: "exomem_oauth_register_rejection", stage });
  return new NextResponse(null, { status: 404, headers: oauthNoStoreHeaders() });
}

/**
 * The two refusals that say "busy": the network address's limit and a full generic partition,
 * while the lane is enabled. The server's metadata already advertises this endpoint then, so the
 * answer tells a caller nothing it cannot read, and an assistant that registers a client for each
 * user retries after the wait instead of reading a 404 as a route that does not exist. A disabled
 * lane stays a 404.
 */
async function busy(stage: RegisterRejectionStage, waitSeconds: () => Promise<number>) {
  try {
    if (!(await genericClientLaneEnabled())) return refused(stage);
  } catch {
    return refused(stage);
  }
  console.error({ event: "exomem_oauth_register_rejection", stage });
  return new NextResponse(null, {
    status: 429,
    headers: { ...oauthNoStoreHeaders(), "retry-after": String(await waitSeconds()) },
  });
}

function rateLimited(rule: ExomemRateLimitRule, networkKey: string): Promise<NextResponse> {
  return busy("rate_limit", () =>
    exomemRateLimitResetSeconds(rule, networkKey).catch(() => rule.windowSeconds)
  );
}

/**
 * Whether the /48 key applies to this request. Unrelated customers share a /48 (a cloud carves
 * /64s or /56s out of one), so the key lets a neighbour spend what an assistant on the same /48
 * needs; it applies only while the generic partition has fewer free slots than the sweep keeps,
 * the one time that a flood threatens anyone's slot. A partition whose room cannot be read keeps
 * the key: a wait is cheaper than a flood that nothing bounds.
 */
function prefixKeyApplies(): Promise<boolean> {
  return genericPartitionUnderPressure().catch(() => true);
}

/** RFC 7591 dynamic client registration for generic MCP clients. */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const address = clientAddressKey(request) ?? "unavailable";
    const networkKey = clientNetworkKey(address);
    if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.oauthClientRegisterIp, networkKey))) {
      return await rateLimited(EXOMEM_RATE_LIMITS.oauthClientRegisterIp, networkKey);
    }
    // The /48 comes second so that a request the /64 refuses never spends from it: one noisy /64
    // then cannot use up the /48 for its neighbours.
    const prefixKey = clientNetworkPrefixKey(address);
    if (
      prefixKey !== null &&
      (await prefixKeyApplies()) &&
      !(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.oauthClientRegisterIpv6Prefix, prefixKey))
    ) {
      return await rateLimited(EXOMEM_RATE_LIMITS.oauthClientRegisterIpv6Prefix, prefixKey);
    }
    let body: unknown;
    try {
      body = await readBoundedJsonRequest(request, MAX_REGISTRATION_BODY_BYTES);
    } catch {
      return refused("request");
    }
    const registration = validateGenericClientRegistration(body);
    if (!registration) return refused("request");
    const client = await registerGenericMcpClient(registration);
    // A null with the lane enabled is a full partition: a lane that is disabled never reaches here
    // with a client, and a server-assigned identifier does not collide.
    if (!client) return busy("partition_full", async () => FULL_PARTITION_RETRY_AFTER_SECONDS);
    // Only what this server honours for the client: no secret, the code flow,
    // and the redirects and name it stored.
    return NextResponse.json(
      {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(client.issuedAt.getTime() / 1000),
        ...(client.clientName === null ? {} : { client_name: client.clientName }),
        redirect_uris: client.redirectUris,
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      { status: 201, headers: oauthNoStoreHeaders() }
    );
  } catch {
    return refused("unhandled");
  }
}
