"use client";

import { useEffect, useState } from "react";
import { LiveLine } from "@/components/exomem/LiveLine";
import {
  HOME_CONNECTED_SERVICES_ANCHOR,
  HOME_INSTRUCTIONS_ANCHOR,
  HOME_TENANT_LOCK_ANCHOR,
  HOME_YOUR_DATA_ANCHOR,
} from "@/lib/exomem/home-anchors";
import { appPagePathHere } from "@/lib/exomem-hosted/hosted-browser";
import { SIGN_IN_ANCHOR } from "../_factors/home-factors";
import { AppSign } from "./home-app-sign";
import { StorageBar } from "./home-account";
import { Hero } from "./home-chrome";
import { waysIn } from "./home-connect";
import { type HomeFacts, useHomeFacts } from "./home-facts";
import { HomeLink, type HomePage, homePageTitle, PageIcon } from "./home-frame";
import { count } from "./home-format";
import { ImportButton } from "./home-import";
import { OverviewNotices } from "./home-notices";
import { comeSoFar, goesOnFrom, StatusPlaceholder, TileAppsPlaceholder } from "./home-placeholders";
import { useHome } from "./home-provider";
import { Chevron } from "./home-rows";
import { activityUnavailableText, appGlyph, appState } from "./home-view";
import { behindHash } from "./library-name";
import home from "./home.module.css";
import styles from "./home-pages.module.css";

/** Where the parts of the one-page Home went, for a link that names one of them. */
const MOVED: Record<string, string> = {
  [HOME_YOUR_DATA_ANCHOR]: "settings",
  [SIGN_IN_ANCHOR]: "settings",
  [HOME_TENANT_LOCK_ANCHOR]: "settings",
  [HOME_CONNECTED_SERVICES_ANCHOR]: "settings",
  [HOME_INSTRUCTIONS_ANCHOR]: "apps",
};

/** One line under the title: what the memory does now, or else what it holds. */
function Status({ facts }: { facts: HomeFacts }) {
  const { activity, activityReadFailed, lostAt, pulse } = useHome();
  const live = facts.liveLine;
  const held = facts.firstNote ? `Your first note · ${facts.firstNote}` : facts.statusLine;
  const note =
    live || facts.variant === "ended" ? null : (activityUnavailableText(activity) ?? null);
  if (!live && !held && !note) {
    // The line's room is kept while its read is on the way, so that the tiles stay where they are.
    if (activity !== null || activityReadFailed || facts.variant === "ended") return null;
    return (
      <>
        <p className="sr-only">Reading what your memory did last…</p>
        <StatusPlaceholder />
      </>
    );
  }
  return (
    <div className={styles.status}>
      {live ? (
        // Not a live region: the time ticks every second, which a screen reader would repeat.
        <LiveLine
          variant="home"
          eventKey={live.key}
          active={pulse !== null}
          glyph={live.sign && <AppSign size="line" sign={live.sign} />}
        >
          {live.text}
        </LiveLine>
      ) : (
        <LiveLine variant="home" eventKey="held" active={false}>
          {held ?? note}
        </LiveLine>
      )}
      {live && held && <span>{held}</span>}
      {held && note && <span>{note}</span>}
      {facts.variant === "export_pause" && lostAt === null && (
        <HomeLink to="settings" at={HOME_YOUR_DATA_ANCHOR} className={home.inlineButton}>
          See the export
        </HomeLink>
      )}
    </div>
  );
}

/** The head of a tile. It covers the tile, so that a press beside what the tile holds opens it too. */
function TileHead({ to, count: number }: { to: Exclude<HomePage, "overview">; count?: number }) {
  return (
    <HomeLink to={to} className={styles.tileHead} data-tile={to}>
      <PageIcon page={to} />
      <h2>{homePageTitle(to)}</h2>
      {number !== undefined && <span className={styles.tileCount}>{count(number)}</span>}
      <span className={styles.tileGo}>
        <Chevron />
      </span>
    </HomeLink>
  );
}

function AppsTile({ facts }: { facts: HomeFacts }) {
  const { appsFailed, billing, clock, connect, pulseApp, showApp } = useHome();
  const { connected } = facts;
  const ended = facts.variant === "ended";
  const first = connected?.length === 0 && !ended;
  return (
    <section className={styles.tile} aria-label={homePageTitle("apps")}>
      <TileHead to="apps" count={connected?.length || undefined} />
      {connected === null && !appsFailed && <p className="sr-only">Reading your apps…</p>}
      <div className={styles.tileBody}>
        {appsFailed && (
          <p className={styles.tileNote} role="status">
            Your apps can’t be listed right now. Try again in a minute.
          </p>
        )}
        {ended && connected?.length === 0 && (
          <p className={styles.tileNote}>
            {billing?.checkoutAvailable
              ? "Off for now. Connect an app when you resubscribe."
              : "Off for now."}
          </p>
        )}
        {connected === null ? (
          !appsFailed && <TileAppsPlaceholder />
        ) : first ? (
          <div className={`${styles.apps} ${styles.appsFirst}`}>
            {waysIn().map((way) => (
              <button
                key={way.id}
                type="button"
                className={styles.app}
                aria-haspopup="dialog"
                onClick={() => connect(way)}
              >
                <AppSign size="first" sign={way.sign} />
                <b>{way.name}</b>
                <span>Connect</span>
              </button>
            ))}
          </div>
        ) : (
          <div className={styles.apps}>
            {connected.map((app) => (
              <HomeLink
                key={app.id}
                to="apps"
                className={styles.app}
                data-off={ended || app.session.state === "signed_out" || undefined}
                onClick={() => showApp(app.id)}
              >
                <AppSign size="tile" sign={appGlyph(app)} active={pulseApp?.id === app.id} />
                <b>{app.displayName}</b>
                <span>{ended ? "off for now" : appState(app, clock)}</span>
              </HomeLink>
            ))}
            {!ended && (
              <button
                type="button"
                className={styles.app}
                aria-label="Add an app"
                aria-haspopup="dialog"
                onClick={() => connect("add")}
              >
                <AppSign size="tile" sign={null} />
                <b>Add</b>
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function SettingsTile({ facts }: { facts: HomeFacts }) {
  const { plan, storage } = facts;
  const figures =
    storage.state === "split"
      ? [
          { name: "Notes", figure: storage.vault },
          { name: "Media", figure: storage.media },
        ]
      : storage.state === "known"
        ? [{ name: "Storage", figure: storage }]
        : [];
  return (
    <section
      className={`${styles.tile} ${styles.tileStrip}`}
      aria-label={homePageTitle("settings")}
    >
      <TileHead to="settings" />
      <div className={styles.stripBody}>
        {figures.map(
          ({ name, figure }) =>
            figure.state === "known" && (
              <span key={name}>
                <i>{name}</i>
                <StorageBar fraction={figure.fraction} />
                {figure.line}
              </span>
            )
        )}
        <span>
          <i>{plan.name}</i>
          {plan.meta && <b>{plan.meta}</b>}
        </span>
      </div>
    </section>
  );
}

/** Whether the tiles have come in: they do so once, not on every return to the page. */
let entered = false;

/** Home's first page: what is true now, what needs the owner, and the way to everything else. */
export default function Overview() {
  const facts = useHomeFacts();
  const [since] = useState(() => (entered ? null : comeSoFar("[data-entering] > *")));
  useEffect(() => {
    entered = true;
    const anchor = behindHash();
    const page = Object.hasOwn(MOVED, anchor) ? MOVED[anchor] : null;
    if (page) window.location.replace(`${appPagePathHere(`/exomem/home/${page}`)}#${anchor}`);
  }, []);
  return (
    <>
      <Hero headline={facts.headline} action={<ImportButton />}>
        <Status facts={facts} />
      </Hero>
      <OverviewNotices facts={facts} />
      <div
        className={styles.tiles}
        data-entering={since !== null || undefined}
        style={goesOnFrom(since)}
      >
        <AppsTile facts={facts} />
        <SettingsTile facts={facts} />
      </div>
    </>
  );
}
