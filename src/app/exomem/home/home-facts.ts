import { useHome } from "./home-provider";
import {
  activityFacts,
  appsServed,
  banner,
  firstNoteLine,
  type HomeVariant,
  isLive,
  levelsView,
  liveLine,
  LOST_HEADLINE,
  lostRead,
  notices,
  planView,
  signedOutApp,
  statusCopy,
  storageView,
  withoutLeftovers,
} from "./home-view";

type Home = ReturnType<typeof useHome>;

/** What Home's pages say about one state of the memory, computed once for all three. */
function homeFacts(home: Home, variant: HomeVariant) {
  const { account, billing, clock, disconnected, exportOffered, lastLive, lostAt, reviewer } = home;
  const lost = lostAt !== null ? lostRead(lastLive, lostAt, clock) : null;
  const facts = lost
    ? lost.facts
    : home.activityReadFailed
      ? null
      : activityFacts(home.activity, home.activityAt);
  const line =
    variant === "ended" || (home.activityReadFailed && lostAt === null)
      ? null
      : liveLine(facts, home.apps ?? [], disconnected, clock);
  const connected =
    home.apps && withoutLeftovers(home.apps).filter((app) => !disconnected.has(app.id));
  const status = statusCopy(
    variant,
    reviewer,
    facts,
    clock,
    // While Evermatter cannot be reached, no live line shows, so the time of a save stays here.
    lostAt === null && line !== null,
    connected?.length === 0
  );
  // The time of the read that the lost state's numbers come from (Home board).
  const lostTime = lost?.time ?? null;
  const storage =
    home.status?.lifecycle.state === "unread"
      ? ({ state: "unread" } as const)
      : storageView(home.status?.storage ?? null, clock);
  const canAddStorage =
    Boolean(home.storageOffered) && !reviewer && variant === "on" && billing?.source === "paddle";
  return {
    variant,
    headline: lostAt === null ? status.headline : LOST_HEADLINE,
    // While Evermatter cannot be reached, everything below is as old as the last answer.
    statusLine:
      lostAt === null
        ? status.statusLine
        : lostTime
          ? [`As of ${lostTime}`, status.statusLine].filter(Boolean).join(" · ")
          : null,
    liveLine: lostAt === null ? line : null,
    /** The apps that are connected now; null until the list arrives. */
    connected,
    lostTime,
    storage,
    canAddStorage,
    notices: notices(variant, account, storage, exportOffered, canAddStorage),
    banner: banner(variant, account, billing, clock, exportOffered),
    firstNote: isLive(variant) && lostAt === null ? firstNoteLine(facts, clock) : null,
    levels: levelsView(home.levels),
    plan: planView(variant, account, billing, clock),
    served: appsServed(variant),
    // While the memory serves no app, a sign-in changes nothing.
    signedOut: appsServed(variant) && connected ? signedOutApp(connected) : null,
  };
}

export type HomeFacts = ReturnType<typeof homeFacts>;

/** For a page of Home: the provider shows none before there is a memory to speak of. */
export function useHomeFacts(): HomeFacts {
  const home = useHome();
  return homeFacts(home, home.mode.kind === "home" ? home.mode.variant : "unknown");
}
