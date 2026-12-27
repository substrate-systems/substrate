import { z } from "zod";

/** The longest token that Home sends on; a ListenBrainz token is much shorter. */
export const SOURCE_TOKEN_MAX_LENGTH = 256;

/** What Home reads about the person's ListenBrainz connection. */
export const SourceConnectionView = z.discriminatedUnion("state", [
  z.object({ state: z.literal("not_connected") }),
  z.object({ state: z.literal("expired"), account: z.string() }),
  z.object({
    state: z.literal("connected"),
    account: z.string(),
    expiresAt: z.iso.datetime(),
    /** The connection runs out soon, so Home asks the person to connect again. */
    expiresSoon: z.boolean(),
    /** False after the setting was turned off: the person can still disconnect. */
    offered: z.boolean(),
  }),
]);
export type SourceConnectionView = z.infer<typeof SourceConnectionView>;

/** What one change came to. A failure to tell is an HTTP error and never one of these. */
export const SourceConnectionOutcome = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("connected"),
    connection: SourceConnectionView,
    /** Whether the cell took the request for the first fetch. */
    fetchStarted: z.boolean(),
  }),
  /** The last connection names another account, and nothing was made. */
  z.object({
    state: z.literal("question"),
    account: z.string(),
    previousAccount: z.string(),
    question: z.string(),
  }),
  z.object({ state: z.literal("token_refused") }),
  z.object({ state: z.literal("no_answer") }),
  /** The vault still keeps its collections as files; no connection is left. */
  z.object({ state: z.literal("after_move") }),
  /** A collection of the person's own, kept as files, has the title; no connection is left. */
  z.object({ state: z.literal("title_taken") }),
  z.object({ state: z.literal("not_connected") }),
]);
export type SourceConnectionOutcome = z.infer<typeof SourceConnectionOutcome>;
