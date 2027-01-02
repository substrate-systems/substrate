"use client";

import { useEffect, useState } from "react";
import { CheckoutInline } from "@/components/exomem/CheckoutInline";
import type { FieldKind } from "@/components/exomem/FlowField";
import { CLIENT_PLATFORM_NAMES } from "@/lib/exomem-hosted/client-platforms";
import { appPagePathHere, getPrivateJson } from "@/lib/exomem-hosted/hosted-browser";
import type { Known } from "@/lib/exomem-hosted/known";
import {
  exportMemoryAction,
  goHome,
  openBillingPortal,
  signOut,
  useCameBack,
} from "../_journey/account-actions";
import {
  breakCopy,
  chooseCopy,
  failureCopy,
  inviteCopy,
  joinedCopy,
  otherAppCopy,
  startCopy,
  consentCopy,
  UNNAMED_APP,
  waitingCopy,
  type PluginApp,
} from "../_journey/copy";
import { appTile, JourneyPage } from "../_journey/JourneyPage";
import {
  ChoiceList,
  DoneLine,
  LevelTune,
  openElsewhere,
  SignedInLine,
  StepActions,
  StepHeading,
  EndedActions,
  endedLede,
  StepNotice,
  WaitNote,
  type Choice,
} from "../_journey/parts";
import { useReaderDate } from "../_journey/reader-date";
import { StartFlow } from "../_journey/start-flow";
import type { PasskeyAvailability } from "../_factors/availability";
import { levelContextTitle, offerInviter, type FriendOffer } from "../home/home-view";
import { CopyLine } from "../landing/CopyLine";
import { joinedSince, pollDelay, type ListedApp } from "./join-rule";
import { useLevelSave } from "./level-save";
import type { SetupScreen } from "./setup-screen";

export type SetupFacts = {
  screen: SetupScreen;
  email: string;
  tenantId: string;
  keptUntil: Known<string>;
  /** "EX-XXXX", quoted to support. */
  supportReference: string;
  /** The Cloud MCP address; null when it is not configured. */
  mcpAddress: string | null;
  /** The assistants' own connector pages. */
  settings: Record<PluginApp, string | null>;
  /** Published plugin listings, separate from settings used to reconnect an app. */
  listings: Partial<Record<PluginApp, string>>;
  /** Whether sign-in offers the app reviewer's entry, as the sign-in page does. */
  reviewerEnabled: boolean;
  /** What passkeys the sign-in step may offer (`passkeyAvailability()`). */
  passkeys: PasskeyAvailability;
  /** The price checkout charges, previewed in the browser; null shows no amount. */
  priceId: string | null;
  /** The account's friend offer, which checkout applies. */
  friendOffer: FriendOffer;
  /** Whether Home offers an export: the export flag. */
  exportOffered: boolean;
  /** Whether checkout can start now, as Home's billing summary says (a resubscription here). */
  checkoutAvailable: boolean;
  /** The unpaid place was released, so checkout can start only after a new invitation. */
  placeReleased: boolean;
  /** A payment that our records do not have yet; the checkout asks the server about it. */
  confirmingTransactionId: string | null;
  /** A returning paid account resumes setup without another checkout. */
  paidPlan?: boolean;
  returnedTransactionId?: string;
};

type Phase = SetupScreen | "confirming" | "again" | "waiting" | "other" | "joined" | "switched";

// kindOf() in the board.
const KIND: Record<Exclude<Phase, "switched">, FieldKind> = {
  subscribe: "live",
  confirming: "hold",
  preparing: "done",
  choose: "live",
  again: "done",
  waiting: "live",
  other: "live",
  joined: "done",
  ended: "stop",
  paused: "stop",
  suspended: "stop",
};

// The board repeats the signed-in email under the actions on a desktop only here.
const SIGNED_IN_ON_DESKTOP: Phase[] = ["subscribe", "choose", "waiting", "other", "joined"];

const PLUGIN_APPS: PluginApp[] = ["claude", "openai"];

/**
 * An app on a plugin platform carries Exomem's skills; any other app needs the
 * instructions pasted in, at the level the person picks.
 */
function hasPlugin(app: ListedApp): boolean {
  return PLUGIN_APPS.some((platform) => platform === app.platform);
}

/** An app on the list from GET /api/evermatter/apps, as far as this page reads it. */
function listedApps(body: Record<string, unknown>): ListedApp[] {
  const apps = Array.isArray(body.apps) ? body.apps : [];
  return apps.flatMap((item: unknown) => {
    const app = item as Record<string, unknown>;
    return typeof app.id === "string" &&
      typeof app.displayName === "string" &&
      typeof app.lastAuthorizedAt === "string" &&
      (app.context === "coding" || app.context === "conversation")
      ? [
          {
            id: app.id,
            displayName: app.displayName,
            platform: typeof app.platform === "string" ? app.platform : null,
            context: app.context,
            lastAuthorizedAt: app.lastAuthorizedAt,
          },
        ]
      : [];
  });
}

/** Platforms with a live connection; a closed set, the client_platform CHECK values. */
function connectedPlatforms(apps: ListedApp[]): Set<string> {
  return new Set(apps.flatMap((app) => (app.platform ? [app.platform] : [])));
}

/**
 * The joined step for an app without the plugin: pick a level, read and copy its
 * instructions. The pick is saved for the app's context when the cell can take it.
 */
function JoinedLevels({ app }: { app: ListedApp }) {
  // The board starts an app without the plugin at Balanced, the coding agents' default.
  const { level, choose, save, savable } = useLevelSave(app.context, "balanced");
  return (
    <>
      <StepHeading
        title={joinedCopy.title(app.displayName)}
        lede={savable ? joinedCopy.ledeSaving : joinedCopy.ledeWithoutPlugin}
      />
      <LevelTune
        level={level}
        onLevel={choose}
        saveNote={
          save.kind === "not_saved"
            ? joinedCopy.notSaved
            : save.kind === "refused"
              ? save.text
              : save.kind === "saved"
                ? joinedCopy.saved(levelContextTitle(app.context).toLowerCase())
                : null
        }
      />
    </>
  );
}

export default function SetupClient({
  facts,
  statusPageUrl,
}: {
  facts: SetupFacts;
  statusPageUrl: string;
}) {
  const [focusHeading, setFocusHeading] = useState(false);
  const [phase, setPhase] = useState<Phase>(facts.screen);
  const [waitingFor, setWaitingFor] = useState<PluginApp>("claude");
  const [waitingUrl, setWaitingUrl] = useState<string | null>(null);
  const [joined, setJoined] = useState<ListedApp | null>(null);
  const [connected, setConnected] = useState<Set<string>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useCameBack(() => setBusy(false));
  const [returnHandled, setReturnHandled] = useState(false);
  const keptUntil = useReaderDate(facts.keptUntil);

  // The server knows what comes next after a payment or a sign-out: ask it again.
  const current = phase;
  const inviter = offerInviter(facts.friendOffer);

  // Preparing: ask for the cell's state until it is ready.
  useEffect(() => {
    // CheckoutInline owns paid readiness, including its account binding and recovery.
    if (current !== "preparing" || facts.paidPlan) return;
    let timer = 0;
    let active = true;
    const check = async () => {
      try {
        const body = await getPrivateJson("/api/evermatter/status");
        const state = (body.status as { state?: unknown } | undefined)?.state;
        if (!active) return;
        if (state === "ready") {
          setPhase("choose");
          return;
        }
        // After a checkout the server page keeps a stopped cell here, so a reload would repeat.
        if (state !== "preparing" && !(state === "degraded" && facts.returnedTransactionId)) {
          // Anything else is a different step, or Home; the server page computes which.
          window.location.reload();
          return;
        }
      } catch {
        // Try again on the next beat; a lost session reloads into sign-in below.
      }
      if (active) timer = window.setTimeout(check, pollDelay(0));
    };
    void check();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [current, facts.paidPlan, facts.returnedTransactionId]);

  // Choose: which assistants already have Exomem.
  useEffect(() => {
    if (current !== "choose" && current !== "joined") return;
    let active = true;
    getPrivateJson("/api/evermatter/apps")
      .then((body) => {
        if (active) setConnected(connectedPlatforms(listedApps(body)));
      })
      .catch(() => {
        // Unknown stays unmarked: no row claims a connection it cannot show.
      });
    return () => {
      active = false;
    };
  }, [current]);

  // Waiting: poll the app list until an app connects after the first poll.
  useEffect(() => {
    if (current !== "waiting" && current !== "other") return;
    let timer = 0;
    let active = true;
    let baseline: string | null = null;
    const started = Date.now();
    const poll = async () => {
      try {
        const body = await getPrivateJson("/api/evermatter/apps");
        if (!active) return;
        if (baseline === null) {
          baseline = typeof body.serverTime === "string" ? body.serverTime : null;
        } else {
          const apps = listedApps(body);
          const app = joinedSince(baseline, apps);
          if (app) {
            setConnected(connectedPlatforms(apps));
            setJoined(app);
            setPhase("joined");
            return;
          }
        }
      } catch {
        // Keep waiting; the next poll tries again.
      }
      if (active) timer = window.setTimeout(poll, pollDelay(Date.now() - started));
    };
    void poll();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [current]);

  async function resume() {
    setBusy(true);
    if (!(await openBillingPortal())) {
      setBusy(false);
      setFailure(failureCopy.generic);
    }
  }

  async function switchAccount() {
    setFocusHeading(true);
    if (!(await signOut())) {
      setFailure(failureCopy.generic);
      return;
    }
    // The page is now the start page: a reload shows it again.
    window.history.replaceState(null, "", appPagePathHere("/exomem/sign-in"));
    setPhase("switched");
  }

  if (current === "switched") {
    return (
      <StartFlow
        focusHeading
        context={{ kind: "web" }}
        reviewerEnabled={facts.reviewerEnabled}
        statusPageUrl={statusPageUrl}
        frame={{}}
        passkeys={facts.passkeys}
        notice={{ text: startCopy.switched(facts.email), attention: false }}
      />
    );
  }

  if (
    (!returnHandled && !!facts.returnedTransactionId) ||
    current === "subscribe" ||
    current === "confirming" ||
    (current === "preparing" && facts.paidPlan)
  ) {
    return (
      <CheckoutInline
        email={facts.email}
        tenantId={facts.tenantId}
        inviter={inviter}
        exportOffered={facts.exportOffered}
        purchase={facts}
        supportReference={facts.supportReference}
        paidOnArrival={current === "preparing" && !facts.returnedTransactionId}
        returnedTransactionId={returnHandled ? undefined : facts.returnedTransactionId}
        onReady={() => {
          setFocusHeading(true);
          setReturnHandled(true);
          setPhase("choose");
        }}
      />
    );
  }

  const exportMemory = exportMemoryAction(facts.exportOffered);
  const failureNotice = (
    <StepNotice attention announce visible={!!failure}>
      {failure ?? failureCopy.generic}
    </StepNotice>
  );
  const app = breakCopy.webApp;

  /** The steps about one app show it beside Evermatter. */
  function shownApp() {
    if (current === "waiting" || current === "again")
      return appTile({
        displayName: CLIENT_PLATFORM_NAMES[waitingFor],
        platform: waitingFor,
        loopback: false,
      });
    if (current === "other")
      return appTile({ displayName: UNNAMED_APP, platform: null, loopback: false });
    return current === "joined" && joined ? appTile({ ...joined, loopback: false }) : undefined;
  }

  let body;
  switch (current) {
    case "preparing":
      body = (
        <>
          <StepHeading title={inviteCopy.accepting.title} lede={inviteCopy.accepting.lede} />
          <WaitNote>{inviteCopy.accepting.waiting}</WaitNote>
        </>
      );
      break;
    case "choose": {
      const choices: Choice[] = PLUGIN_APPS.map((platform) => {
        const name = CLIENT_PLATFORM_NAMES[platform];
        const isConnected = connected.has(platform);
        return {
          key: platform,
          name,
          also: chooseCopy.rows[platform].also,
          glyph: chooseCopy.rows[platform].glyph,
          cta: isConnected ? chooseCopy.connected : chooseCopy.open(name),
          sign: isConnected ? undefined : { mark: "↗", phoneOnly: false },
          current: isConnected,
          onPick: () => {
            setFocusHeading(true);
            setWaitingFor(platform);
            if (isConnected) setPhase("again");
            else {
              const installUrl = facts.listings[platform] ?? facts.settings[platform];
              if (!installUrl) {
                setPhase("other");
                return;
              }
              setWaitingUrl(installUrl);
              openElsewhere(installUrl);
              setPhase("waiting");
            }
          },
        };
      });
      choices.push({
        key: "other",
        ...chooseCopy.other,
        sign: { mark: "→", phoneOnly: true },
        current: false,
        onPick: () => {
          setFocusHeading(true);
          setPhase("other");
        },
      });
      body = (
        <>
          <StepHeading title={chooseCopy.title} lede={chooseCopy.lede} />
          <ChoiceList choices={choices} />
          <StepActions secondary={{ label: joinedCopy.home, onClick: () => goHome() }} />
        </>
      );
      break;
    }
    case "again": {
      const name = CLIENT_PLATFORM_NAMES[waitingFor];
      const settings = facts.settings[waitingFor];
      body = (
        <>
          <StepHeading title={consentCopy.again.title(name)} lede={consentCopy.again.lede} />
          <StepActions
            primary={{
              label: consentCopy.again.primary,
              onClick: () => {
                setFocusHeading(true);
                if (settings) {
                  setWaitingUrl(settings);
                  openElsewhere(settings);
                  setPhase("waiting");
                } else setPhase("other");
              },
            }}
            secondary={{
              label: consentCopy.again.keep,
              onClick: () => {
                setFocusHeading(true);
                setPhase("choose");
              },
            }}
          />
        </>
      );
      break;
    }
    case "waiting": {
      const name = CLIENT_PLATFORM_NAMES[waitingFor];
      const installUrl = waitingUrl;
      // A first install opens the published listing; a reconnection opens the app's settings.
      const where =
        (installUrl !== null &&
          installUrl === facts.listings[waitingFor] &&
          waitingCopy.atListing[waitingFor]) ||
        waitingCopy.where[waitingFor];
      body = (
        <>
          <StepHeading
            title={waitingCopy.title(name)}
            lede={`${where} ${waitingCopy.then(name)}`}
          />
          {waitingFor === "claude" && facts.mcpAddress ? (
            <>
              <StepNotice>{waitingCopy.addToClaude}</StepNotice>
              <CopyLine text={facts.mcpAddress} />
            </>
          ) : null}
          <WaitNote>{waitingCopy.waitingFor(name)}</WaitNote>
          <StepActions
            primary={
              installUrl
                ? {
                    label: `Open ${name} again ↗`,
                    onClick: () => openElsewhere(installUrl),
                  }
                : null
            }
            secondary={{
              label: waitingCopy.pickAnother,
              onClick: () => {
                setFocusHeading(true);
                setPhase("choose");
              },
            }}
          />
        </>
      );
      break;
    }
    case "other":
      body = (
        <>
          <StepHeading title={otherAppCopy.title} lede={otherAppCopy.lede} />
          {facts.mcpAddress ? (
            <CopyLine text={facts.mcpAddress} />
          ) : (
            <StepNotice attention announce>
              {failureCopy.generic}
            </StepNotice>
          )}
          <WaitNote>{waitingCopy.waitingFor(UNNAMED_APP)}</WaitNote>
          <StepActions
            secondary={{
              label: waitingCopy.pickAnother,
              onClick: () => {
                setFocusHeading(true);
                setPhase("choose");
              },
            }}
          />
        </>
      );
      break;
    case "joined": {
      const app = joined!;
      const plugin = hasPlugin(app);
      body = (
        <>
          {plugin ? (
            <StepHeading title={joinedCopy.title(app.displayName)} lede={joinedCopy.lede} />
          ) : (
            <JoinedLevels app={app} />
          )}
          <StepActions
            primary={{ label: joinedCopy.home, onClick: () => goHome() }}
            secondary={{
              label: joinedCopy.another,
              onClick: () => {
                setFocusHeading(true);
                setPhase("choose");
              },
            }}
          />
        </>
      );
      break;
    }
    case "ended":
      body = (
        <>
          <StepHeading
            title={breakCopy.ended.title}
            lede={endedLede({
              until: keptUntil,
              app,
              exportOffered: facts.exportOffered,
              checkoutAvailable: facts.checkoutAvailable,
              inviter,
            })}
          />
          <EndedActions
            resubscribe={
              facts.checkoutAvailable
                ? {
                    opening: false,
                    subscribe: async () => {
                      setFocusHeading(true);
                      setPhase("subscribe");
                    },
                  }
                : null
            }
            exportMemory={exportMemory}
          />
        </>
      );
      break;
    case "paused":
      body = (
        <>
          <StepHeading title={breakCopy.paused.title} lede={breakCopy.paused.lede(app)} />
          <StepActions
            primary={{
              label: breakCopy.paused.resume,
              working: busy,
              onClick: () => void resume(),
            }}
            secondary={{ ...exportMemory, bordered: true }}
          />
        </>
      );
      break;
    case "suspended":
      body = (
        <>
          <StepHeading
            title={breakCopy.suspended.title}
            lede={
              facts.exportOffered
                ? breakCopy.suspended.lede(app)
                : breakCopy.suspended.ledeWithoutExport(app)
            }
          />
          <StepNotice>{breakCopy.suspended.notice(facts.supportReference)}</StepNotice>
          <StepActions
            primary={{
              label: breakCopy.suspended.contact,
              onClick: () => window.location.assign(appPagePathHere("/exomem/support")),
            }}
            secondary={{ ...exportMemory, bordered: true }}
          />
        </>
      );
      break;
  }

  return (
    <JourneyPage
      kind={KIND[current]}
      app={shownApp()}
      headerEmail={facts.email}
      stepKey={current}
      focusHeading={focusHeading}
    >
      {body}
      {failureNotice}
      <SignedInLine
        email={facts.email}
        onSwitch={() => void switchAccount()}
        onDesktop={SIGNED_IN_ON_DESKTOP.includes(current)}
      />
      {current === "joined" && joined && hasPlugin(joined) ? (
        <DoneLine>{joinedCopy.done(joined.displayName)}</DoneLine>
      ) : null}
    </JourneyPage>
  );
}
