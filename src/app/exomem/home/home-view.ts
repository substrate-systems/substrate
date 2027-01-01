// What Home says, computed from what the routes returned. Every function here is
// pure: data and the reader's clock in, words out. Copy comes from the Home board
// (docs/exomem-design/reference/boards/Home-Page.dc.html) and the approved export
// copy; a value the server does not know drops its clause rather than inventing one.

import { subscribeLine } from "@/components/exomem/subscribe-line";
import { formatMoney } from "@/lib/exomem/money";
import { activityEventKey, type ActivityEvent } from "./home-activity";
import {
  CLIENT_FAMILY_NAMES,
  CLIENT_FAMILY_GLYPHS,
  CLIENT_PLATFORM_GLYPHS,
  displayNameClaimedByApp,
} from "@/lib/exomem-hosted/client-platforms";
import type {
  ActivityClientFamily,
  CloudHomeUnavailableReason,
} from "@/lib/exomem-hosted/cloud-home-mcp";
import type { CloudMediaFigure } from "@/lib/exomem-hosted/cloud-status";
import type {
  HomeAccount,
  HomeActivity,
  HomeApp,
  HomeBilling,
  HomeExport,
  HomeLevels,
  HomeStorage,
  HomeWhatsNew,
  LevelContext,
  LevelKey,
  NOT_RELEASED,
} from "./home-api";
import {
  ago,
  count,
  dayMonth,
  dayMonthTime,
  dayWord,
  gigabytes,
  hourMinute,
  releaseDay,
  secondsAgo,
  shortDateTime,
  type Clock,
} from "./home-format";
import type { PaddlePricePreview } from "@/lib/paddle";
import { breakCopy, consentCopy, schemeCopy, subscribeCopy } from "../_journey/copy";
import { friendCheckoutPanel, type PricePanel } from "../invite/invite-view";
import type { Lifecycle } from "./home-state";

// --- Which Home ---

/**
 * on: the memory is live · readonly: a payment failed · ended: the subscription
 * ended and the memory is kept · paused / suspended: the cell is stopped ·
 * trouble: the cell should run and does not · export_pause: an export holds it ·
 * hold_pause: maintenance holds it (a backup, an upgrade) and ends by itself ·
 * returning: a memory that worked before starts again; nothing says when, or if, it will ·
 * unknown: the account could not be read, so Home claims no state for it.
 */
export type HomeVariant =
  | "on"
  | "readonly"
  | "ended"
  | "paused"
  | "suspended"
  | "trouble"
  | "export_pause"
  | "hold_pause"
  | "returning"
  | "unread"
  | "unknown";

/** Where the first account read is: Home says nothing about the account until it settles. */
export type AccountRead = "loading" | "failed" | "known";

export type HomeMode =
  | { kind: "loading" }
  | { kind: "subscribe" }
  | { kind: "preparing" }
  | { kind: "deleting" }
  | { kind: "deleted" }
  | { kind: "home"; variant: HomeVariant };

/** The account's friend offer, as the account view reports it. */
export type FriendOffer = Pick<HomeAccount["plan"]["friendPrice"], "offered" | "inviterName">;

/**
 * Whether the subscribe step may ask Paddle for the usual price: only for an account it has
 * read (a non-null offer) that holds no friend offer. Checkout charges the friend price instead.
 */
export function showsUsualPrice(offer: FriendOffer | null): boolean {
  return offer !== null && !offer.offered;
}

/** Who gave the friend offer that checkout applies; null without one, or once the name is gone. */
export function offerInviter(offer: FriendOffer | null): string | null {
  return offer?.offered ? offer.inviterName : null;
}

/**
 * The subscribe step's line and price card, on Home, setup and consent. An account with a
 * friend offer reads the friend line and the "shown at checkout" card. An offer whose
 * inviter's name went with their account reads that Paddle shows the price at checkout.
 */
export function subscribeView(
  offer: FriendOffer | null,
  price: PaddlePricePreview | null,
  app?: string
): { line: string; friendCard: PricePanel | null } {
  const inviter = offerInviter(offer);
  return inviter
    ? { line: subscribeCopy.friendLede(inviter), friendCard: friendCheckoutPanel(inviter) }
    : { line: subscribeLine(showsUsualPrice(offer) ? price : null, app), friendCard: null };
}

/** The lifecycle says whether the cell serves; the account step says why it does or does not. */
export function homeMode(
  lifecycle: Lifecycle,
  account: HomeAccount | null,
  accountRead: AccountRead
): HomeMode {
  const step = account?.step ?? null;
  // These states draw the account's Home, so they wait for the account and never guess it.
  const needsAccount =
    lifecycle.state === "suspended" ||
    lifecycle.state === "degraded" ||
    lifecycle.state === "unread" ||
    lifecycle.state === "ready";
  if (needsAccount && accountRead === "loading") return { kind: "loading" };
  if (needsAccount && !account) return { kind: "home", variant: "unknown" };
  switch (lifecycle.state) {
    case "loading":
      return { kind: "loading" };
    case "awaiting_payment":
      return { kind: "subscribe" };
    case "preparing":
      return { kind: "preparing" };
    case "deletion_pending":
      return { kind: "deleting" };
    case "deleted":
      return { kind: "deleted" };
    case "suspended":
      if (step === "paused") return { kind: "home", variant: "paused" };
      if (step === "ended") return { kind: "home", variant: "ended" };
      return { kind: "home", variant: "suspended" };
    case "degraded":
      if (lifecycle.code === "CELL_PAUSED_FOR_EXPORT")
        return { kind: "home", variant: "export_pause" };
      if (lifecycle.code === "CELL_PAUSED_FOR_HOLD") return { kind: "home", variant: "hold_pause" };
      if (lifecycle.code === "CELL_RETURNING") return { kind: "home", variant: "returning" };
      return { kind: "home", variant: "trouble" };
    case "unread":
      return { kind: "home", variant: "unread" };
    case "ready":
      if (step === "connect-read-only") return { kind: "home", variant: "readonly" };
      if (step === "ended") return { kind: "home", variant: "ended" };
      return { kind: "home", variant: "on" };
  }
}

/** Amber, the breathing mark and the lit web are for a memory that is on. */
export function isLive(variant: HomeVariant): boolean {
  return variant === "on";
}

/** The gateway passes an app's calls to a running or read-only cell, and records their use, only then. */
export function appsServed(variant: HomeVariant): boolean {
  return variant === "on" || variant === "readonly";
}

// --- Live activity ---

export type ActivityFacts = {
  noteCount: number | null;
  newest: ActivityEvent | null;
  lastSave: ActivityEvent | null;
  since: string;
  /** The cell's clock minus the browser's, when the answer arrived. */
  cellOffsetMs: number;
  /** The memory's list also held what the owner read in Home. */
  homeReads: boolean;
};

/**
 * Null when activity is unavailable or not released: Home then shows no count and no
 * line. `receivedAt` is the browser's time when the answer arrived.
 */
export function activityFacts(
  activity: HomeActivity | typeof NOT_RELEASED | null,
  receivedAt: number
): ActivityFacts | null {
  if (!activity || activity === "not_released" || activity.state !== "live") return null;
  // The cell lists events newest first.
  return {
    noteCount: activity.note_count,
    newest: activity.events[0] ?? null,
    lastSave: activity.events.find((event) => event.action === "saved") ?? null,
    since: activity.since,
    homeReads: activity.home_reads === true,
    cellOffsetMs: Date.parse(activity.as_of) - receivedAt,
  };
}

// What Home says in place of the live line when the cell could not report activity.
// Every reason the server can give has an entry, so a new reason fails tsc here; null
// keeps the line empty, as Home did before for a stopped, starting, unreachable or
// outdated cell.
const UNAVAILABLE_ACTIVITY: Record<CloudHomeUnavailableReason, string | null> = {
  CELL_STOPPED: null,
  CELL_NOT_READY: null,
  CELL_UNREACHABLE: null,
  CELL_OUTDATED: null,
  HOME_CLIENT_DISABLED: "Activity isn’t available right now.",
  ACCOUNT_ACCESS_CLOSED: "Activity isn’t available for this account.",
};

// --- Lost ---

/** The last activity read that reached the cell, and when Home received it. */
export type LiveRead = { activity: HomeActivity; at: number };

/**
 * The live read a lost Home may still show. An unreachable cell keeps the last numbers;
 * any other answer that is not live says they no longer hold.
 */
export function keepLiveRead(
  kept: LiveRead | null,
  next: HomeActivity | typeof NOT_RELEASED,
  at: number
): LiveRead | null {
  if (next === "not_released") return null;
  if (next.state === "live") return { activity: next, at };
  return next.reason === "CELL_UNREACHABLE" ? kept : null;
}

/**
 * What a lost Home shows: the kept read's numbers with that read's time, or no numbers
 * with the time of the last status read that reached Exomem.
 */
export function lostRead(
  kept: LiveRead | null,
  statusReadAt: number | null,
  clock: Clock
): { facts: ActivityFacts | null; time: string | null } {
  const at = kept ? kept.at : statusReadAt;
  return {
    facts: kept ? activityFacts(kept.activity, kept.at) : null,
    time: at ? hourMinute(at, clock.timeZone) : null,
  };
}

/** The sentence in place of the live line when activity is unavailable, or null for none. */
export function activityUnavailableText(
  activity: HomeActivity | typeof NOT_RELEASED | null
): string | null {
  if (!activity || activity === "not_released" || activity.state !== "unavailable") return null;
  // parseActivity passes on any reason string; one this build does not know shows nothing.
  return UNAVAILABLE_ACTIVITY[activity.reason] ?? null;
}

/** Now on the cell's clock, so an event's age does not depend on the browser's clock. */
function cellNow(facts: ActivityFacts, clock: Clock): number {
  return clock.now + facts.cellOffsetMs;
}

// The cell names a client by its content-free family; null is a client it does not
// name, which the board calls "Your app".

function clientName(family: ActivityClientFamily | null): string {
  return family === null ? "Your app" : CLIENT_FAMILY_NAMES[family];
}

function eventVerb(event: ActivityEvent): string {
  const verb = event.action;
  if (event.items === null) return `${verb} notes`;
  if (event.items === 1) return `${verb} a note`;
  return `${verb} ${count(event.items)} notes`;
}

/** The live line, or null when Home must show nothing in its place. */
export function liveLine(
  facts: ActivityFacts | null,
  apps: readonly HomeApp[],
  disconnected: ReadonlySet<string>,
  clock: Clock
): { text: string; key: string; sign?: string } | null {
  if (!facts) return null;
  // An empty memory has no line: the status line already says "No notes yet", and only the
  // retired `alive: shipped` board drew a waiting line (CANON.md).
  if (facts.noteCount === 0) return null;
  if (facts.newest) {
    const event = facts.newest;
    const actor = event.app_id ? apps.find((app) => app.id === event.app_id) : null;
    const name =
      actor && !disconnected.has(actor.id) ? actor.displayName : clientName(event.client);
    return {
      text: `${name} ${eventVerb(event)} · ${secondsAgo(event.at, cellNow(facts, clock))}`,
      key: activityEventKey(event),
      sign: actor
        ? appGlyph(actor)
        : event.client
          ? CLIENT_FAMILY_GLYPHS[event.client]
          : CLIENT_FAMILY_GLYPHS.other,
    };
  }
  // The memory's list is short: the owner's own reading can have pushed an app's event out, so
  // nothing is known about the apps, nor since when.
  if (facts.homeReads) return null;
  return {
    // `since` is when the cell's call record became complete (on Cloud, when the cell
    // started), so it opens a window; it is not a past activity.
    text: `On since ${shortDateTime(facts.since, clock.timeZone)} · no assistant activity yet`,
    key: "idle",
  };
}

/** The first save on a new account. The note's path stays in the cell: the channel is content free. */
export function firstNoteLine(facts: ActivityFacts | null, clock: Clock): string | null {
  if (!facts || facts.noteCount !== 1 || !facts.lastSave) return null;
  return `saved by ${clientName(facts.lastSave.client)} ${ago(facts.lastSave.at, cellNow(facts, clock))}`;
}

// --- Headline and status line ---

function notes(n: number, example = false): string {
  return `${count(n)} ${example ? "example " : ""}note${n === 1 ? "" : "s"}`;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function joined(parts: (string | null | false | undefined)[]): string | null {
  const kept = parts.filter((part): part is string => Boolean(part));
  return kept.length ? kept.join(" · ") : null;
}

/** A status line starts with a capital, whichever part is first. */
function line(parts: (string | null | false)[]): string | null {
  const text = joined(parts);
  return text ? capitalise(text) : null;
}

export const LOST_HEADLINE = "Can’t reach Evermatter";

/**
 * The headline and the status line. `liveLineShown` says whether the live line is on screen:
 * when its event is the last save, it already says when the memory last changed, so the
 * status line leaves out "last saved" and the time shows once.
 */
export function statusCopy(
  variant: HomeVariant,
  reviewer: boolean,
  facts: ActivityFacts | null,
  clock: Clock,
  liveLineShown: boolean,
  /** The list of apps arrived, and it is empty. */
  noApps = false
): { headline: string; statusLine: string | null } {
  const n = facts?.noteCount ?? null;
  // activityFacts takes both from the same event list, so the same event is the same object.
  const saveOnLiveLine = liveLineShown && facts?.newest != null && facts.newest === facts.lastSave;
  const saved =
    facts?.lastSave && !saveOnLiveLine
      ? `last saved ${ago(facts.lastSave.at, cellNow(facts, clock))}`
      : null;
  switch (variant) {
    case "on":
      if (reviewer) {
        return {
          headline: "Your memory is on",
          statusLine: line(["Sample account", n !== null && notes(n, true), saved]),
        };
      }
      return {
        headline: noApps ? "Connect your first app" : "Your memory is on",
        statusLine:
          n === 0
            ? noApps
              ? "Nothing saved yet"
              : "No notes yet · ask your assistant to remember something"
            : line([n !== null && notes(n), saved]),
      };
    case "readonly":
      return {
        headline: "Read-only for now",
        statusLine: line([n !== null && notes(n)]),
      };
    case "ended":
      return {
        headline: "Subscription ended",
        statusLine: line([n !== null && notes(n), "read-only"]),
      };
    case "paused":
      return { headline: breakCopy.paused.title, statusLine: null };
    case "suspended":
      return { headline: "This Evermatter is suspended", statusLine: null };
    case "trouble":
      return { headline: "Your memories are safe.", statusLine: null };
    case "export_pause":
      return {
        headline: "Paused for your export",
        statusLine: "Your assistants are back in a few minutes.",
      };
    case "hold_pause":
      return {
        headline: "Paused for maintenance",
        statusLine: "It ends by itself, and your assistants are back after it.",
      };
    case "returning":
      return {
        headline: "Your Evermatter is coming back",
        // The server knows only that the start is not finished, so no claim about the data.
        statusLine: "It is starting again. This usually takes a few minutes.",
      };
    case "unread":
      // The lost notice carries the retry, so the status says only what is known.
      return { headline: LOST_HEADLINE, statusLine: null };
    case "unknown":
      return {
        headline: "Your Evermatter",
        statusLine: "Your account details can’t be read right now. Try again in a minute.",
      };
  }
}

// --- The banner: the account's state and its one action ---

export type BannerAction = "fix_billing" | "resubscribe" | "resume";

/** `exports`: the memory cannot be used, and Home offers its copy beside the banner's own action. */
export type Banner = { text: string; action: BannerAction | null; exports: boolean };

/** What the account alone says, for a cell that is not up yet: its payment state still holds. */
function stepVariant(account: HomeAccount | null): HomeVariant {
  if (account?.step === "ended") return "ended";
  if (account?.step === "connect-read-only") return "readonly";
  return "returning";
}

/**
 * The account's banner. `exportOffered` is false while the export flag is off: Home then
 * shows no export row, so no sentence offers one (design.md deviation (s)).
 */
export function banner(
  variant: HomeVariant,
  account: HomeAccount | null,
  billing: HomeBilling | null,
  clock: Clock,
  exportOffered: boolean
): Banner | null {
  if (account?.kind === "reviewer") {
    const ends = account.reviewerEndsAt.value;
    return {
      text: `Reviewer access for the app directory review. It holds sample notes only${
        ends ? ` and ends on ${dayMonth(ends, clock.timeZone)}` : ""
      }. Everything here works as it does for a customer.`,
      action: null,
      exports: false,
    };
  }
  switch (variant === "returning" ? stepVariant(account) : variant) {
    case "readonly": {
      const until = account?.readOnlyUntil.value;
      return {
        text: `Payment failed. Nothing new is saved.${
          until ? ` Paddle tries again until ${dayMonth(until, clock.timeZone)}.` : ""
        }`,
        action: billing?.portalAvailable ? "fix_billing" : null,
        exports: false,
      };
    }
    case "ended": {
      const kept = account?.keptUntil.value;
      const until = kept ? dayMonth(kept, clock.timeZone) : null;
      // Without a checkout to start, nothing asks the owner to resubscribe (design.md (af)).
      if (!billing?.checkoutAvailable) {
        return {
          text: breakCopy.ended.ledeWithoutCheckout(until, exportOffered),
          action: null,
          exports: exportOffered,
        };
      }
      return {
        text: `${until ? `Kept until ${until}. ` : ""}${
          exportOffered ? "Export it, or resubscribe" : "Resubscribe"
        } to get it all back.`,
        action: "resubscribe",
        exports: exportOffered,
      };
    }
    // The Journey board's paused step, for a web start (design.md (ac)).
    case "paused":
      return {
        text: breakCopy.paused.lede(breakCopy.webApp),
        action: billing?.portalAvailable ? "resume" : null,
        exports: false,
      };
    case "suspended":
      return {
        text: exportOffered
          ? "It can’t connect to your assistant while it’s suspended. Your memory is safe, and you can still export it."
          : "It can’t connect to your assistant while it’s suspended. Your memory is safe.",
        action: null,
        exports: exportOffered,
      };
    default:
      return null;
  }
}

// --- Notices: shown only while true ---

export type HomeNotice = {
  key: string;
  text: string;
  /** Amber edge: a live state that needs the person now. */
  attention: boolean;
  /** Fixed Home controls, in order; none for a notice that only informs. */
  actions: ("check_again" | "copy_reference" | "status_page" | "support" | "storage")[];
};

export function notices(
  variant: HomeVariant,
  account: HomeAccount | null,
  storage: StorageView,
  /** False while the export flag is off; see `banner`. */
  exportOffered: boolean,
  /** The same current eligibility that offers storage in Plan and account. */
  canAddStorage: boolean
): HomeNotice[] {
  const list: HomeNotice[] = [];
  const reference = account?.supportReference ?? null;
  // The board's trouble notice says saving is slow and recall works. Home cannot tell
  // that state apart, and here the cell does not answer, so it keeps its own words and
  // always adds the board's status page link (design.md (v)).
  if (variant === "trouble") {
    list.push({
      key: "trouble",
      text: `Evermatter is having trouble waking up. We are retrying without moving your data anywhere else.${
        reference ? ` Support reference: ${reference}.` : ""
      }`,
      attention: false,
      actions: [...(reference ? (["copy_reference"] as const) : []), "status_page" as const],
    });
  }
  // Nothing stored says since when the cell starts, so this shows from the first moment and
  // never turns into the trouble notice by itself.
  if (variant === "returning") {
    list.push({
      key: "returning",
      text: `If it doesn’t come back, look at the status page.${
        reference ? ` Support reference: ${reference}.` : ""
      }`,
      attention: false,
      actions: ["check_again", ...(reference ? (["copy_reference"] as const) : []), "status_page"],
    });
  }
  // An ended memory is deleted when its kept window closes. Without an export, support
  // makes the copy, the way the suspended notice below sends the owner there.
  if (variant === "ended" && !exportOffered) {
    list.push({
      key: "copy",
      text: `For a copy of your memory, write to support${reference ? ` and quote ${reference}` : ""}.`,
      attention: false,
      actions: ["support"],
    });
  }
  if (variant === "suspended" && reference) {
    list.push({
      key: "suspended",
      text: `Write to support and quote ${reference}. We’ll tell you why it was suspended and what happens next.`,
      attention: false,
      actions: ["support"],
    });
  }
  const volume = volumeShare(storage);
  if (volume && volume.fraction >= 1) {
    list.push({
      key: "full",
      text: "Storage is full. Nothing new is saved.",
      attention: true,
      actions: canAddStorage ? ["storage"] : [],
    });
  } else if (volume && volume.fraction >= 0.8) {
    list.push({
      key: "filling",
      // Floor: a disk that is not full never reads as 100%.
      // Storage grows only by hand (design.md (as)), so the board's "or let it grow
      // automatically" is left out.
      text: `Storage is ${Math.floor(volume.fraction * 100)}% full.`,
      attention: false,
      actions: canAddStorage ? ["storage"] : [],
    });
  }
  return list;
}

// --- Connected apps ---

/** The sign of an app that we cannot name ourselves, as on the consent page. */
export const NEUTRAL_SIGN = "MCP";

/**
 * A letter only for a product or a name that we vouch for. The first letter of a name, or of an
 * address, that the app chose would give a stranger's "Claude" the sign of Claude.
 */
export function appGlyph(app: HomeApp): string {
  if (app.kind === "local") return ">_";
  if (app.platform === "claude" || app.platform === "openai")
    return CLIENT_PLATFORM_GLYPHS[app.platform];
  return (
    (app.displayNameSource === "operator" && app.displayName.trim().charAt(0).toUpperCase()) ||
    NEUTRAL_SIGN
  );
}

// A product display rule, not data: elapsed time rather than calendar days, so an
// app used on Friday evening does not read quiet on Monday morning.
const QUIET_AFTER_MS = 3 * 24 * 3_600_000;

/**
 * What a signed-in app says after a long silence. An app can drop its own login without the
 * server ending the sign-in, and the silence is the only sign of it Home has. While the cell
 * serves no calls, silence says nothing about the app.
 */
export function appSilence(app: HomeApp, clock: Clock, served: boolean): string | null {
  const last = app.lastUsedAt;
  if (!last || !served || app.session.state !== "signed_in") return null;
  if (clock.now - Date.parse(last) < QUIET_AFTER_MS) return null;
  return `not used since ${dayMonth(last, clock.timeZone)} · reconnect it in the app if that’s unexpected`;
}

/** What stands with a name that the app gave itself, in every state: where its access goes. */
export function appClaim(app: HomeApp): string | null {
  if (!displayNameClaimedByApp(app.displayNameSource)) return null;
  const destination =
    app.kind === "local"
      ? "this computer"
      : app.redirectHosts
          .map((host) => (app.redirectSchemes.includes(host) ? schemeCopy(host) : host))
          .join(", ");
  return `name from the app · sends access to ${destination}`;
}

/**
 * Whether the app can still reach the memory, when it connected and when it last reached it.
 * A signed-out app leads with when it lost access and what reconnecting takes. On a reviewer
 * account it says the app joined during the review; a name the app gave itself shows where
 * access goes.
 */
export function appMeta(app: HomeApp, clock: Clock, reviewer: boolean, served: boolean): string {
  const parts: string[] = [];
  if (app.session.state === "signed_out") {
    const since = app.session.since === null ? null : dayMonth(app.session.since, clock.timeZone);
    parts.push(since === null ? "signed out" : `signed out since ${since}`);
    parts.push(`open ${app.displayName} and connect again`);
  } else {
    // An app connected within the hour reads "connected just now" or "12 minutes ago",
    // as the board draws a fresh account; a reviewer's row keeps the date.
    const recent = !reviewer && clock.now - Date.parse(app.connectedAt) < 3_600_000;
    const connected = recent
      ? ago(app.connectedAt, clock.now)
      : dayMonth(app.connectedAt, clock.timeZone);
    // A state the read gave no answer to is unknown, never signed in.
    parts.push(app.session.state === "unknown" ? "sign-in unknown" : "signed in");
    parts.push(`connected ${connected}`);
    if (reviewer) parts.push("during review");
    // No lastUsedAt (an older server, or no use recorded) says nothing about use, never a guess.
    if (app.lastUsedAt)
      parts.push(appSilence(app, clock, served) ?? `used ${dayWord(app.lastUsedAt, clock)}`);
  }
  const claim = appClaim(app);
  if (claim) parts.push(claim);
  return parts.join(" · ");
}

/** The state of an app under its sign: signed out, or the day of its last use. */
export function appState(app: HomeApp, clock: Clock): string | null {
  if (app.session.state === "signed_out") return "signed out";
  // No last use says nothing about use (appMeta), so nothing stands there.
  return app.lastUsedAt ? dayWord(app.lastUsedAt, clock) : null;
}

/** An app of a platform that we checked is that platform's, also when its name is its own. */
const namesItself = (app: HomeApp) => !app.platform && appClaim(app) !== null;

/** When an app was last let in. One that signs in again by its old registration keeps its first day. */
const letIn = (app: HomeApp) => Date.parse(app.lastAuthorizedAt ?? app.connectedAt);

/** Whether `other` came after `app`: one that can still reach the memory always did. */
function after(other: HomeApp, app: HomeApp): boolean {
  if (other.session.state !== "signed_out") return true;
  const [one, two] = [letIn(other), letIn(app)];
  return one === two ? other.id > app.id : one > two;
}

/** Whether `app` is a signed-out entry that the same app left behind when it connected as `other`. */
const leftBehind = (app: HomeApp, other: HomeApp) =>
  other !== app &&
  app.session.state === "signed_out" &&
  other.displayName === app.displayName &&
  (!namesItself(other) || namesItself(app)) &&
  after(other, app);

/**
 * The apps without the signed-out entries that the same app left behind: it registers anew when it
 * connects again. Every entry that can still reach the memory stays. An app that names itself
 * never stands for one whose name we vouch for.
 */
export function withoutLeftovers(apps: readonly HomeApp[]): HomeApp[] {
  return apps.filter((app) => !apps.some((other) => leftBehind(app, other)));
}

/** The entries that `app` hides. Without them, an older one would take its place in the list. */
export const leftoversOf = (app: HomeApp, apps: readonly HomeApp[]) =>
  apps.filter((other) => leftBehind(other, app));

/** The app to connect again: one that is signed out and has not come back as another entry. */
export const signedOutApp = (connected: readonly HomeApp[]): HomeApp | null =>
  withoutLeftovers(connected).find((app) => app.session.state === "signed_out") ?? null;

// --- Delete ---

/**
 * How long the emailed deletion link works, in whole minutes, from two server times:
 * the link's expiry and the server's time when it answered. Null when either is missing.
 */
export function deletionLinkMinutes(
  expiresAt: string | null,
  serverDate: string | null
): number | null {
  const expires = expiresAt ? Date.parse(expiresAt) : NaN;
  const answered = serverDate ? Date.parse(serverDate) : NaN;
  if (Number.isNaN(expires) || Number.isNaN(answered)) return null;
  return Math.max(1, Math.round((expires - answered) / 60_000));
}

// --- Involvement levels ---

const LEVEL_ROWS: readonly { context: LevelContext; title: string }[] = [
  { context: "conversation", title: "Chat apps" },
  { context: "coding", title: "Coding agents" },
];

/** "Chat apps" or "Coding agents": the row a context's level shows in. */
export function levelContextTitle(context: LevelContext): string {
  return LEVEL_ROWS.find((row) => row.context === context)!.title;
}

export type LevelsView =
  | { state: "hidden" }
  | { state: "loading" }
  | { state: "unavailable"; text: string }
  | {
      state: "live";
      revision: string;
      lockedText: string | null;
      rows: { context: LevelContext; level: LevelKey }[];
    };

const LEVELS_UNREADABLE = "Levels can’t be read right now. Try again in a minute.";

// Every reason the server can give has its own sentence, so a new reason fails tsc here.
const UNAVAILABLE_LEVELS: Record<CloudHomeUnavailableReason, string> = {
  CELL_STOPPED: "Levels can’t be read while your Evermatter is stopped.",
  CELL_NOT_READY: "Levels can’t be read right now.",
  CELL_UNREACHABLE: LEVELS_UNREADABLE,
  CELL_OUTDATED: "Levels need a newer Evermatter. It updates soon.",
  HOME_CLIENT_DISABLED: "Levels aren’t available right now.",
  ACCOUNT_ACCESS_CLOSED: "Levels aren’t available for this account.",
};

export function levelsView(levels: HomeLevels | typeof NOT_RELEASED | null): LevelsView {
  if (levels === "not_released") return { state: "hidden" };
  if (levels === null) return { state: "loading" };
  if (levels.state === "unavailable") {
    return {
      state: "unavailable",
      // parseLevels passes on any reason string, so one this build does not know still reads.
      text: UNAVAILABLE_LEVELS[levels.reason] ?? LEVELS_UNREADABLE,
    };
  }
  return {
    state: "live",
    revision: levels.revision,
    lockedText:
      levels.locked_by === "read_only"
        ? "Levels can’t change while Evermatter is read-only."
        : null,
    rows: LEVEL_ROWS.map(({ context }) => ({ context, level: levels.levels[context].level })),
  };
}

/** The connected apps each level applies to, by name, in list order. */
export function appsByContext(
  apps: readonly HomeApp[] | null,
  disconnected: ReadonlySet<string>
): Record<LevelContext, string[]> {
  const names: Record<LevelContext, string[]> = { conversation: [], coding: [] };
  for (const app of apps ?? []) {
    if (!disconnected.has(app.id)) names[app.context].push(app.displayName);
  }
  return names;
}

export function levelRefusalText(code: string): string {
  if (code === "PREFERENCE_CONFLICT")
    return "This changed elsewhere a moment ago. It shows the level in use now.";
  if (code === "CLOUD_CELL_READ_ONLY") return "Levels can’t change while Evermatter is read-only.";
  if (code === "PREFERENCE_OPERATOR_OVERRIDE") return "An operator setting fixes these levels.";
  return "That didn’t finish. Try again in a minute.";
}

// --- What's new ---

/**
 * One change. `title` is the short headline the release build wrote; a note from an
 * image built before titles existed has none and shows its sentence instead.
 */
export type WhatsNewItem = { key: string; title: string | null; text: string };

/** Changes behind one row that the owner opens. */
export type WhatsNewFold = {
  key: string;
  label: string;
  /** The row's number, unless its label says it. */
  count: string | null;
  items: WhatsNewItem[];
};

export type WhatsNewSectionView = {
  /** The running version Home rendered: what "Got it" records. */
  version: string;
  /** The days of the releases: "25 – 26 Nov", or the one day: "26 November". */
  days: string;
  /** The changes that show at once, newest first. */
  items: WhatsNewItem[];
  /** Every other change: by group, or the older days in one row when no note names a group. */
  folds: WhatsNewFold[];
};

/** The groups that a note's author can choose, in the order Home shows them. */
const WHATS_NEW_GROUPS = [
  ["find", "Finding things"],
  ["save", "Saving and editing"],
  ["lists", "Lists and plans"],
  ["media", "Pictures, files and recordings"],
  ["apps", "Apps and your own server"],
  ["privacy", "Privacy and sharing"],
  ["speed", "Speed and reliability"],
] as const;
/** The small repairs. They fold into one row at the end. */
const WHATS_NEW_FIXES = "fix";
/** How many of the newest changes stay open above the groups. */
const WHATS_NEW_OPEN_ITEMS = 4;
/** Up to this many, every change is open: rows for groups of one would hide more than they sort. */
const WHATS_NEW_UNGROUPED_ITEMS = 6;

/** How many of the newest release days the pane lists before it folds the rest. */
const WHATS_NEW_OPEN_DAYS = 2;

/** "25 – 26 Nov" within one month, else "30 Oct – 2 Nov"; one day reads as that day. */
function dayRange(oldest: string, newest: string, clock: Clock): string {
  if (oldest === newest) return releaseDay(newest, clock, "long");
  const last = releaseDay(newest, clock);
  const sameMonth = oldest.slice(0, 7) === newest.slice(0, 7);
  return `${sameMonth ? Number(oldest.slice(8, 10)) : releaseDay(oldest, clock)} – ${last}`;
}

/**
 * The section's content. Null when Home shows no section: before the read, when
 * the cell serves no notes, or when no release qualifies. Titles and sentences are
 * the cell's own text; Home orders them by release day, newest first, and adds only
 * the dates and the counts.
 */
export function whatsNewView(
  whatsNew: HomeWhatsNew | typeof NOT_RELEASED | null,
  clock: Clock
): WhatsNewSectionView | null {
  if (whatsNew === null || whatsNew === "not_released" || whatsNew.state !== "live") return null;
  type Grouped = WhatsNewItem & { group: string | null };
  const days: { key: string; items: Grouped[] }[] = [];
  // The cell lists releases newest first; a day keeps its releases in that order.
  for (const release of whatsNew.releases) {
    let day = days.find((known) => known.key === release.released_on);
    for (const note of release.notes) {
      if (note.text.trim() === "") continue;
      if (!day) {
        day = { key: release.released_on, items: [] };
        days.push(day);
      }
      day.items.push({
        key: `${release.version}:${day.items.length}`,
        title: note.title,
        text: note.text,
        group: note.group ?? null,
      });
    }
  }
  if (days.length === 0) return null;
  // Newest day first by date, so a release numbered higher but dated earlier cannot turn
  // the range around. ISO dates sort as text.
  days.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  const shown = {
    version: whatsNew.version,
    days: dayRange(days[days.length - 1].key, days[0].key, clock),
  };
  const all = days.flatMap((day) => day.items);
  const plain = (items: Grouped[]): WhatsNewItem[] =>
    items.map(({ key, title, text }) => ({ key, title, text }));
  if (all.some(({ group }) => group !== null)) {
    const isFix = ({ group }: Grouped) => group === WHATS_NEW_FIXES;
    // An update of small fixes alone shows them: one closed row would say nothing of what is new.
    const onlyFixes = all.every(isFix);
    const changes = onlyFixes ? all : all.filter((item) => !isFix(item));
    const open =
      changes.length <= WHATS_NEW_UNGROUPED_ITEMS ? changes.length : WHATS_NEW_OPEN_ITEMS;
    const rest = onlyFixes ? [] : changes.slice(open);
    const fixes = onlyFixes ? all.slice(open) : all.filter(isFix);
    const isKnown = (group: string | null) => WHATS_NEW_GROUPS.some(([key]) => key === group);
    const fold = (key: string, label: string, items: Grouped[]) => ({
      key,
      label,
      count: count(items.length),
      items: plain(items),
    });
    return {
      ...shown,
      items: plain(changes.slice(0, open)),
      folds: [
        ...WHATS_NEW_GROUPS.map(([key, label]) =>
          fold(
            key,
            label,
            rest.filter(({ group }) => group === key)
          )
        ),
        fold(
          "other",
          "Other changes",
          rest.filter(({ group }) => !isKnown(group))
        ),
        fold(WHATS_NEW_FIXES, "Smaller fixes", fixes),
      ].filter(({ items }) => items.length > 0),
    };
  }
  const open = days.slice(0, WHATS_NEW_OPEN_DAYS);
  const folded = days.slice(WHATS_NEW_OPEN_DAYS);
  const foldedItems = folded.flatMap((day) => day.items);
  return {
    ...shown,
    items: plain(open.flatMap((day) => day.items)),
    folds: folded.length
      ? [
          {
            key: "older",
            label: `${count(foldedItems.length)} more · ${dayRange(folded[folded.length - 1].key, folded[0].key, clock)}`,
            count: null,
            items: plain(foldedItems),
          },
        ]
      : [],
  };
}

// --- Plan and account ---

export type PlanView = {
  name: string;
  meta: string;
  action: { label: string; kind: "portal" | "checkout" } | null;
  note: string | null;
};

function planEnds(account: HomeAccount, clock: Clock): string | null {
  const ends = account.endsAt.value;
  return ends ? `ends ${dayMonth(ends, clock.timeZone)}` : null;
}

function nextPayment(account: HomeAccount, clock: Clock): string | null {
  const next = account.nextPaymentAt;
  if (next.value) return `next payment ${dayMonth(next.value, clock.timeZone)}`;
  switch (next.reason) {
    case "complimentary":
      return "no payments";
    case "paused":
      return "paused";
    case "ended":
      return "ended";
    case "ending":
      return planEnds(account, clock) ?? "ending";
    case "not_reported":
      return "next payment not reported yet";
    default:
      return null;
  }
}

export function planView(
  variant: HomeVariant,
  account: HomeAccount | null,
  billing: HomeBilling | null,
  clock: Clock
): PlanView {
  if (!account) return { name: "Plan", meta: "not available right now", action: null, note: null };
  if (account.kind === "reviewer") {
    const ends = account.reviewerEndsAt.value;
    return {
      name: "Reviewer access",
      meta: ends ? `complimentary · ends ${dayMonth(ends, clock.timeZone)}` : "complimentary",
      action: null,
      note: "No billing on a reviewer account. We reset it after the review.",
    };
  }
  const plan = account.plan;
  const friend = plan.friendPrice.applied && variant === "on";
  let name: string;
  if (variant === "ended") name = "No active plan";
  else if (plan.name.value) name = friend ? `${plan.name.value} · friend price` : plan.name.value;
  else if (plan.name.reason === "complimentary") name = "Complimentary access";
  else if (plan.name.reason === "no_subscription") name = "No active plan";
  else name = "Plan not reported yet";

  let meta: string | null;
  if (variant === "readonly") {
    // Cancelling does not stop Paddle's retries before the period ends.
    meta = joined(["payment failed · retrying", planEnds(account, clock)]);
  } else if (variant === "ended") {
    // The board's "ended 12 October"; a date the account does not know drops out.
    const ended = account.endedAt.value;
    meta = ended ? `ended ${dayMonth(ended, clock.timeZone)}` : "ended";
  } else {
    const inviter = friend && plan.friendPrice.inviterName;
    // The amount Paddle previews for the next payment, in en-GB like Home's dates. Unknown
    // shows no number at all, and so does a payment with no date: no money is promised
    // for a payment that may not come.
    const amount = account.nextPaymentAt.value ? account.nextPaymentAmount.value : null;
    const price = amount && formatMoney(amount);
    meta = joined([price, inviter && `from ${inviter}’s invitation`, nextPayment(account, clock)]);
  }

  let action: PlanView["action"] = null;
  if (variant === "readonly" && billing?.portalAvailable) {
    action = { label: consentCopy.readOnly.fixBilling, kind: "portal" };
  } else if (variant === "ended" && billing?.checkoutAvailable) {
    action = { label: breakCopy.ended.resubscribe, kind: "checkout" };
  } else if (variant !== "ended" && billing?.portalAvailable) {
    action = { label: "Manage billing", kind: "portal" };
  }
  return {
    name,
    meta: meta ?? "",
    action,
    note: null,
  };
}

// --- Storage: the real disk ---

/** One of a media-store cell's two figures, against its own limit. */
export type StorageFigureView =
  | { state: "known"; line: string; total: string; fraction: number }
  | { state: "unknown" };

export type StorageView =
  | { state: "unknown" }
  // No status read reached Exomem, so the disk was not read either.
  | { state: "unread" }
  | {
      state: "known";
      line: string;
      total: string;
      fraction: number;
      measured: string;
    }
  // A cell with a media store: the vault against the volume, the stored originals against
  // their allowance. Either figure can be unknown while the other is known.
  | {
      state: "split";
      vault: StorageFigureView;
      media: StorageFigureView;
      measured: string;
    };

function figureView(figure: CloudMediaFigure): StorageFigureView {
  if (figure.state !== "known") return { state: "unknown" };
  const total = gigabytes(figure.limit_bytes);
  return {
    state: "known",
    line: `${gigabytes(figure.used_bytes)} of ${total} GB`,
    total,
    // Against an allowance of zero any use is over it, and no use is none.
    fraction:
      figure.limit_bytes > 0
        ? figure.used_bytes / figure.limit_bytes
        : figure.used_bytes > 0
          ? 1
          : 0,
  };
}

/** The volume's share and size when Home can say it: what the full-disk notices read. */
function volumeShare(storage: StorageView): { fraction: number } | null {
  if (storage.state === "known") return storage;
  if (storage.state === "split" && storage.vault.state === "known") return storage.vault;
  return null;
}

export function storageView(storage: HomeStorage | null, clock: Clock): StorageView {
  if (storage?.media) {
    return {
      state: "split",
      vault: figureView(storage.media.vault),
      media: figureView(storage.media.media),
      measured: `measured ${shortDateTime(storage.media.observed_at, clock.timeZone)}`,
    };
  }
  if (!storage || storage.state !== "known") return { state: "unknown" };
  const total = gigabytes(storage.filesystem_bytes);
  return {
    state: "known",
    line: `${gigabytes(storage.used_bytes)} of ${total} GB`,
    total,
    fraction: storage.used_bytes / storage.filesystem_bytes,
    measured: `measured ${shortDateTime(storage.observed_at, clock.timeZone)}`,
  };
}

// --- Export ---

export type ExportView = {
  /** What an export does that an owner must know before it starts. */
  description: string | null;
  /** The row under the export row, if any. */
  detail:
    | { kind: "packing"; text: string }
    | { kind: "ready"; text: string; exportId: string }
    | { kind: "failed"; text: string }
    | { kind: "expired"; text: string }
    | null;
  busy: boolean;
};

export function exportView(summary: HomeExport, clock: Clock): ExportView {
  const pauses = summary.pauses_assistants;
  const before = [
    summary.new_export_format && "Keep this browser available until you save the ZIP.",
    pauses && summary.state !== "packing" && "Your assistants pause for a few minutes.",
  ].filter(Boolean);
  const description = before.length ? before.join(" ") : null;
  switch (summary.state) {
    case "none":
      return { description, detail: null, busy: false };
    case "packing":
      return {
        description,
        busy: true,
        detail: {
          kind: "packing",
          text: pauses
            ? "Packing your notes and files… Your assistants are back in a few minutes. We’ll email you when it’s ready."
            : "Packing your notes and files… We’ll email you when it’s ready.",
        },
      };
    case "ready": {
      const hours = Math.round(
        (Date.parse(summary.expires_at) - Date.parse(summary.ready_at)) / 3_600_000
      );
      const kept = hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} h`;
      return {
        description,
        busy: false,
        detail: {
          kind: "ready",
          exportId: summary.export_id,
          // No file name: cellctl names the download, and Home does not copy its rule.
          text: `kept ${kept}, until ${shortDateTime(summary.expires_at, clock.timeZone)}`,
        },
      };
    }
    case "failed":
      return {
        description,
        busy: false,
        // The board's words for every code but one: a case collision is the failure the owner
        // fixes, and a retry fails the same way, so its line names the fix.
        detail: {
          kind: "failed",
          text:
            summary.error_code === "CASE_COLLISION"
              ? "The export stopped: some file or folder names differ only by capital letters. Ask your assistant to merge them, then try again."
              : "The export didn’t finish. Your notes are unchanged.",
        },
      };
    case "expired":
      return {
        description,
        busy: false,
        detail: {
          kind: "expired",
          // A newer export replaced it when the server has no expiry for it.
          text: summary.expires_at
            ? `Your last export was deleted on ${dayMonthTime(summary.expires_at, clock.timeZone)}. Export again any time.`
            : "Your last export was deleted. Export again any time.",
        },
      };
  }
}

/** What a new export does about the protected one the server still holds open. */
export type ExportPredecessor =
  | { kind: "ask"; id: string }
  | { kind: "supersede"; id: string }
  | { kind: "none" };

/**
 * The server names the protected request a new export must supersede. An expired
 * export is already deleted, so the click is consent enough; packing, ready and
 * failed exports can still hold something the owner wants, so replacing them asks
 * first. Without the server's name there is no predecessor.
 */
export function exportPredecessor(summary: HomeExport | null | undefined): ExportPredecessor {
  if (!summary?.new_export_supersedes) return { kind: "none" };
  const id = summary.new_export_supersedes;
  return summary.state === "expired" ? { kind: "supersede", id } : { kind: "ask", id };
}

export function exportRefusalText(
  code: string,
  retryAfterMs: number | null,
  clock: Clock
): string | null {
  switch (code) {
    case "EXPORT_IN_PROGRESS":
    case "EXPORT_CONFLICT":
      return null;
    case "EXPORT_NO_DATA":
      return "There is nothing to export yet: your Evermatter has not started.";
    case "EXPORT_UNAVAILABLE":
      return "Export is not available while your Evermatter is being deleted.";
    case "RATE_LIMITED":
      return retryAfterMs
        ? `You can export again from ${shortDateTime(
            new Date(clock.now + retryAfterMs).toISOString(),
            clock.timeZone
          )}.`
        : "You can export again later.";
    default:
      return "That didn’t finish. Try again in a minute.";
  }
}
