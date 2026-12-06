// OpenAI proves control of an app's domain by fetching this path on the host that serves the
// app's MCP URL. The web app and the Cloud gateway serve different hosts, so both answer it.
export const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";

const MAX_CHALLENGE_LENGTH = 512;

function configuredChallenge(): string | null {
  const value = process.env.OPENAI_APPS_CHALLENGE;
  if (
    !value ||
    value.trim() !== value ||
    value.length > MAX_CHALLENGE_LENGTH ||
    !/^[\x21-\x7e]+$/.test(value)
  ) {
    return null;
  }
  return value;
}

/** The deployment's challenge as no-store plain text, or 404 when none is configured. */
export function openAiAppsChallengeResponse(): Response {
  const challenge = configuredChallenge();
  if (!challenge) return new Response(null, { status: 404 });

  return new Response(challenge, {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    },
  });
}
