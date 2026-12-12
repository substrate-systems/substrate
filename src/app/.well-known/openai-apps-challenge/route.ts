import { openAiAppsChallengeResponse } from "@/lib/openai/apps-challenge";

export const dynamic = "force-dynamic";

export function GET(_request: Request): Response {
  void _request;
  return openAiAppsChallengeResponse();
}
