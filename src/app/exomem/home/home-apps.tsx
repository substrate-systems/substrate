"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import { SegmentedSwitch } from "@/components/exomem/SegmentedSwitch";
import { HOME_INSTRUCTIONS_ANCHOR } from "@/lib/exomem/home-anchors";
import type { HomeApp, LevelContext } from "./home-api";
import { AppSign } from "./home-app-sign";
import { hasPlugin, type WayIn, WaysIn, waysIn, wayInOf } from "./home-connect";
import { type HomeFacts, useHomeFacts } from "./home-facts";
import { PageHead } from "./home-frame";
import { connectedAssistant, InstructionsRow } from "./home-instructions";
import { LevelSwitch } from "./home-levels";
import { PageNotices } from "./home-notices";
import { AppsPlaceholder } from "./home-placeholders";
import { useHome } from "./home-provider";
import { Row, RowButton } from "./home-rows";
import {
  appClaim,
  appGlyph,
  appMeta,
  appsByContext,
  appSilence,
  appState,
  withoutLeftovers,
} from "./home-view";
import { behindHash } from "./library-name";
import pages from "./home-pages.module.css";
import styles from "./home.module.css";

const DISCONNECT_CONFIRM = "It loses access until you connect it again.";
const DISCONNECT_FAILED = "That didn’t finish. Try again in a minute.";
const CONTEXT_FAILED = "That didn’t save. Try again in a minute.";
const PANEL_ID = "home-app";

/** What the row "Connection" says of an app. A state that Home could not read is not "Connected". */
const CONNECTION: Record<HomeApp["session"]["state"], string> = {
  signed_in: "Connected",
  signed_out: "Signed out",
  unknown: "Sign-in unknown",
};

const KINDS: { value: LevelContext; label: string }[] = [
  { value: "conversation", label: "Chat app" },
  { value: "coding", label: "Coding agent" },
];

/** Every app in one row. The one that is pressed opens the panel under it. */
function Dock({
  apps,
  chosen,
  facts,
}: {
  apps: readonly HomeApp[];
  chosen: string;
  facts: HomeFacts;
}) {
  const { clock, connect, disconnected, pulseApp, showApp } = useHome();
  const ended = facts.variant === "ended";
  return (
    <div className={pages.dock} role="group" aria-label="Your apps">
      {apps.map((app) => {
        const off = disconnected.has(app.id);
        return (
          <button
            key={app.id}
            type="button"
            className={pages.docked}
            data-app-id={app.id}
            data-off={ended || off || app.session.state === "signed_out" || undefined}
            aria-pressed={app.id === chosen}
            aria-controls={PANEL_ID}
            onClick={() => showApp(app.id)}
          >
            <AppSign size="dock" sign={appGlyph(app)} active={pulseApp?.id === app.id} />
            <b>{app.displayName}</b>
            <span>{ended ? "off for now" : off ? "disconnected" : appState(app, clock)}</span>
          </button>
        );
      })}
      {!ended && (
        <button
          type="button"
          className={pages.docked}
          aria-label="Add an app"
          aria-haspopup="dialog"
          onClick={() => connect("add")}
        >
          <AppSign size="dock" sign={null} />
          <b>Add</b>
          <span />
        </button>
      )}
    </div>
  );
}

/** What Home knows of an app's connection, when it is anything but connected. */
function notConnected(app: HomeApp, facts: HomeFacts, off: boolean, resubscribes: boolean) {
  if (facts.variant === "ended")
    return resubscribes ? "off for now · reconnects when you resubscribe" : "off for now";
  return off ? `disconnected · to use it again, connect from ${app.displayName}` : null;
}

/** Since when an app is connected, and the way to end it: the second press does it. */
function Connected({ app, facts, onGone }: { app: HomeApp; facts: HomeFacts; onGone: () => void }) {
  const { clock, onDisconnect, reviewer, showApp } = useHome();
  const [step, setStep] = useState<"rest" | "confirm" | "working" | "failed">("rest");
  const press = useRef<HTMLButtonElement>(null);
  const asking = step !== "rest";
  const signedIn = app.session.state === "signed_in";

  async function disconnect() {
    // It stays the shown one, also when it was only the first of the list.
    showApp(app.id);
    setStep("working");
    if (await onDisconnect(app)) onGone();
    else setStep("failed");
  }

  return (
    <div className={`${styles.row} ${styles.rowWraps}`}>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>
          {asking ? "Disconnect?" : signedIn ? "Connected" : "Connection"}
        </span>
        <span className={styles.rowMeta} role={step === "failed" ? "alert" : undefined}>
          {step === "failed"
            ? DISCONNECT_FAILED
            : asking
              ? DISCONNECT_CONFIRM
              : appMeta(app, clock, reviewer, facts.served)}
        </span>
      </span>
      <span className={styles.rowActions}>
        {asking && (
          <Button
            size="row"
            onClick={() => {
              setStep("rest");
              press.current?.focus({ preventScroll: true });
            }}
          >
            Cancel
          </Button>
        )}
        <Button
          ref={press}
          size="row"
          variant={asking ? "primary" : "secondary"}
          working={step === "working"}
          aria-label={`Disconnect ${app.displayName}${asking ? " now" : ""}`}
          onClick={(event) => {
            if (!asking) setStep("confirm");
            // The second press of a double click answers no question.
            else if (event.detail < 2) void disconnect();
          }}
        >
          Disconnect
        </Button>
      </span>
    </div>
  );
}

/** Which of the two levels an app follows. The kind is detected when the app connects. */
function JoinsInAs({ app }: { app: HomeApp }) {
  const { onContext } = useHome();
  const [state, setState] = useState<"rest" | "working" | "failed">("rest");
  async function change(kind: LevelContext) {
    if (state === "working" || kind === app.context) return;
    setState("working");
    setState((await onContext(app, kind)) ? "rest" : "failed");
  }
  return (
    <div className={pages.paneGroup} aria-busy={state === "working" || undefined}>
      <h3>Joins in as</h3>
      <SegmentedSwitch
        size="row"
        label={`${app.displayName} joins in as`}
        options={KINDS}
        value={app.context}
        onChange={(kind) => void change(kind)}
      />
      <p className={styles.levelNote} role="alert">
        {state === "failed" ? CONTEXT_FAILED : null}
      </p>
    </div>
  );
}

/** How much one app joins in, by the level of its kind. */
function AppLevel({ app, facts }: { app: HomeApp; facts: HomeFacts }) {
  const { apps, disconnected, levelMessage, levelPending, onLevel } = useHome();
  const others = appsByContext(
    withoutLeftovers(apps ?? []).filter((other) => other.id !== app.id),
    disconnected
  )[app.context];
  return (
    <LevelSwitch
      view={facts.levels}
      context={app.context}
      appName={app.displayName}
      others={others}
      pending={levelPending}
      message={levelMessage}
      onChange={(context, level, revision) => void onLevel(context, level, revision)}
    />
  );
}

/** What an app takes from Evermatter: its plugin, when it has one, and its instructions. */
function AppParts({ app, facts, way }: { app: HomeApp; facts: HomeFacts; way: WayIn }) {
  const { connect } = useHome();
  return (
    <>
      {hasPlugin(way) && (
        <Row title="Plugin">
          <Button
            size="row"
            variant="ghost"
            aria-label={`Details of the ${app.displayName} plugin`}
            aria-haspopup="dialog"
            onClick={() => connect({ ...way, plugin: true })}
          >
            Details
          </Button>
        </Row>
      )}
      <InstructionsRow app={app} levels={facts.levels} />
    </>
  );
}

/** An app's connection: the row says that it stands, and opens what can be changed about it. */
function Connection({ app, facts }: { app: HomeApp; facts: HomeFacts }) {
  const { billing, clock, disconnected } = useHome();
  const [open, setOpen] = useState(false);
  const title = useRef<HTMLSpanElement>(null);
  const off = disconnected.has(app.id);
  // The row that opened the pane goes with the connection, so the focus moves to the one that stays.
  const gone = useRef(false);
  useEffect(() => {
    if (!off || open || !gone.current) return;
    gone.current = false;
    title.current?.focus({ preventScroll: true });
  }, [off, open]);
  const claim = appClaim(app);
  const state = notConnected(app, facts, off, Boolean(billing?.checkoutAvailable));
  if (state)
    return (
      <div className={styles.row}>
        <span className={styles.rowText}>
          <span ref={title} tabIndex={-1} className={`${styles.rowTitle} ${styles.focusAnchor}`}>
            Connection
          </span>
          <span className={styles.rowMeta}>{claim ? `${state} · ${claim}` : state}</span>
        </span>
      </div>
    );
  const signedOut = app.session.state === "signed_out";
  return (
    <>
      <RowButton
        title="Connection"
        meta={[claim, appSilence(app, clock, facts.served)].filter(Boolean).join(" · ")}
        value={CONNECTION[app.session.state]}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      />
      {open && (
        <Modal
          open
          onClose={() => setOpen(false)}
          title={app.displayName}
          lead={<AppSign sign={appGlyph(app)} />}
          meta={appState(app, clock)}
          placement="side"
        >
          {!signedOut && facts.levels.state !== "hidden" && (
            <div className={pages.paneGroup}>
              <h3>How much it joins in</h3>
              <AppLevel app={app} facts={facts} />
            </div>
          )}
          {!signedOut && <JoinsInAs app={app} />}
          <div className={pages.paneRows}>
            <Connected
              app={app}
              facts={facts}
              onGone={() => {
                gone.current = true;
                setOpen(false);
              }}
            />
          </div>
        </Modal>
      )}
    </>
  );
}

/** Everything about one app. */
function AppPanel({ app, facts }: { app: HomeApp; facts: HomeFacts }) {
  const { connect, disconnected } = useHome();
  const off = disconnected.has(app.id) || facts.variant === "ended";
  const signedOut = !off && app.session.state === "signed_out";
  const way = wayInOf(app, appGlyph(app));
  return (
    <section
      id={PANEL_ID}
      className={`${styles.panel} ${pages.appPanel}`}
      aria-label={app.displayName}
    >
      {signedOut && (
        <div className={pages.signedOut}>
          <h2>{app.displayName} is signed out</h2>
          <Button variant="primary" size="row" onClick={() => connect(way)}>
            Connect again
          </Button>
        </div>
      )}
      <div className={pages.two}>
        {!off && !signedOut && facts.levels.state !== "hidden" && (
          <div>
            <h2 className={styles.sectionTitle}>How much {app.displayName} joins in</h2>
            <AppLevel app={app} facts={facts} />
          </div>
        )}
        <div>
          {!off && <AppParts app={app} facts={facts} way={way} />}
          <Connection app={app} facts={facts} />
        </div>
      </div>
    </section>
  );
}

function AppsBody({ facts }: { facts: HomeFacts }) {
  const { apps: all, appsFailed, billing, connect, disconnected, shownApp } = useHome();
  const apps = all && withoutLeftovers(all);
  const ended = facts.variant === "ended";
  const shown =
    apps?.find((app) => app.id === shownApp) ??
    apps?.find((app) => !disconnected.has(app.id)) ??
    apps?.[0] ??
    null;

  // A link to "Instructions" from before Home had pages: its row arrives with the apps.
  const jumped = useRef(false);
  useEffect(() => {
    if (jumped.current || !all) return;
    jumped.current = true;
    if (behindHash() === HOME_INSTRUCTIONS_ANCHOR)
      document.getElementById(HOME_INSTRUCTIONS_ANCHOR)?.scrollIntoView();
  }, [all]);

  // The apps that are connected have their guide in the panel.
  const known = new Set((facts.connected ?? []).map(connectedAssistant));
  return (
    <>
      {appsFailed && (
        <p className={pages.pageNote} role="status">
          Your apps can’t be listed right now. Try again in a minute.
        </p>
      )}
      {ended && !appsFailed && apps?.length === 0 && (
        <p className={pages.pageNote}>
          {billing?.checkoutAvailable
            ? "Off for now. Connect an app when you resubscribe."
            : "Off for now."}
        </p>
      )}
      {apps === null && !appsFailed && (
        <>
          <p className="sr-only">Reading your apps…</p>
          <AppsPlaceholder levels={facts.levels.state !== "hidden"} />
        </>
      )}
      {shown && apps && (
        <>
          <Dock apps={apps} chosen={shown.id} facts={facts} />
          <AppPanel key={shown.id} app={shown} facts={facts} />
        </>
      )}
      {!ended && (apps !== null || appsFailed) && (
        <WaysIn
          ways={waysIn().filter((way) => way.id === "other" || !known.has(way.id))}
          onPick={connect}
        />
      )}
    </>
  );
}

/** Home's "Apps": one app at a time, and the way to connect the next. */
export default function AppsPage() {
  const facts = useHomeFacts();
  return (
    <>
      <PageHead page="apps" />
      <PageNotices facts={facts} />
      <AppsBody facts={facts} />
    </>
  );
}
