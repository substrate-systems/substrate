import { z } from "zod";

/** The longest token that Home sends on; a ListenBrainz token is much shorter. */
export const SOURCE_TOKEN_MAX_LENGTH = 256;

/** The one service with an on/off switch in Home. Its name is the cell's registry key. */
export const SOUNDIIZ = "soundiiz";

/** Whether the person turned on sending playlists to Soundiiz: what Home reads, and what a change answers. */
export const SoundiizSwitch = z.object({ state: z.enum(["on", "off"]) });
export type SoundiizSwitch = z.infer<typeof SoundiizSwitch>;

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

/**
 * Why the person's cell stored nothing, so that no connection is left: the vault still keeps its
 * collections as files, a list of the person's own has the title that the plays need, more than
 * one list has it, the vault follows another account, or the source is not on for this cell.
 */
export const SourceConnectionBlocked = z.enum([
  "after_move",
  "title_taken",
  "title_twice",
  "other_account",
  "not_available",
]);
export type SourceConnectionBlocked = z.infer<typeof SourceConnectionBlocked>;

/** What one change came to. A failure to tell is an HTTP error and never one of these. */
export const SourceConnectionOutcome = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("connected"),
    connection: SourceConnectionView,
    /**
     * `waits` while the cell is stopped or read-only; `not_started` when another try can help;
     * `off` when the platform turned the source off after the person had connected.
     */
    fetch: z.enum(["started", "waits", "not_started", "off"]),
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
  z.object({ state: SourceConnectionBlocked }),
  z.object({ state: z.literal("not_connected") }),
]);
export type SourceConnectionOutcome = z.infer<typeof SourceConnectionOutcome>;
