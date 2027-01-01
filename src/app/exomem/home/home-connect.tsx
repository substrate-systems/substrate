"use client";

import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button, ButtonLink } from "@/components/exomem/Button";
import { Mark } from "@/components/exomem/Mark";
import { Modal } from "@/components/exomem/Modal";
import {
  CLAUDE_CODE_PLUGIN_LINES,
  CLIENT_PLATFORM_GLYPHS,
  CLIENT_PLATFORM_LISTING_URLS,
} from "@/lib/exomem-hosted/client-platforms";
import { joinedSince, lastAuthorization, pollDelay } from "../setup/join-rule";
import { ASSISTANTS, type Assistant } from "./assistant-instructions";
import type { HomeApp } from "./home-api";
import { AppSign } from "./home-app-sign";
import {
  anyAssistant,
  assistantOf,
  connectedAssistant,
  CopyButton,
  CopyLine,
  InstructionTexts,
} from "./home-instructions";
import { LevelSwitch } from "./home-levels";
import { useHome } from "./home-provider";
import { appClaim, appsByContext, levelsView } from "./home-view";
import styles from "./home.module.css";

/** `place` and `path`: where in the app it goes in; the last name of the path is the one to press. */
type CloudPlugin = {
  download: string;
  guide: string;
  place: string;
  path: readonly string[];
  /** The public listing. The download stays beside it, for a workspace that installs its own. */
  listing?: string;
};

/** A coding agent takes its plugin by lines that the person types. */
type TypedPlugin = {
  place: string;
  lines: readonly string[];
  signIn: { label: string; line: string };
};

const [ADD_MARKETPLACE, INSTALL, SIGN_IN] = CLAUDE_CODE_PLUGIN_LINES;

const PLUGINS: Record<string, CloudPlugin | TypedPlugin> = {
  "claude-ai": {
    download:
      "https://github.com/substrate-systems/evermatter/releases/latest/download/evermatter-claude.zip",
    guide: "https://support.claude.com/en/articles/13837440-use-plugins-in-claude",
    place: "In Claude, on a plan with plugins",
    path: ["Customize › Plugins", "Upload a plugin"],
  },
  chatgpt: {
    listing: CLIENT_PLATFORM_LISTING_URLS.openai,
    download:
      "https://github.com/substrate-systems/evermatter/releases/latest/download/evermatter-openai.zip",
    guide: "https://help.openai.com/en/articles/20001256-plugins-in-chatgpt",
    place: "In ChatGPT, on a plan with plugins",
    path: ["Evermatter", "Connect"],
  },
  claude: {
    place: "In Claude Code",
    lines: [ADD_MARKETPLACE, INSTALL],
    signIn: { label: "Then select evermatter in", line: SIGN_IN },
  },
};

/** One way to connect an app: an assistant that this page has a guide for, or any other. */
export type WayIn = {
  id: string;
  name: string;
  /** Null for an app that has no sign of its own yet. */
  sign: string | null;
  /** Null: any app that supports MCP. */
  assistant: Assistant | null;
  /** Opened to read about its plugin, by an app that is connected. */
  plugin?: boolean;
};

/** `add`: the pane first asks which app. */
export type Connectable = WayIn | "add";

const SIGNS: Record<string, string> = {
  "claude-ai": CLIENT_PLATFORM_GLYPHS.claude,
  chatgpt: CLIENT_PLATFORM_GLYPHS.openai,
};

/** Claude first, as the plugin's own app; the coding agents after the chat apps. */
const ORDER = ["claude-ai", "chatgpt", "claude", "codex"];
const orderOf = (id: string) => (ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length);

const OTHER: WayIn = { id: "other", name: "Another app", sign: null, assistant: null };

/** Every app Home can help to connect. */
export function waysIn(): WayIn[] {
  return [
    ...[...ASSISTANTS]
      .sort((a, b) => orderOf(a.id) - orderOf(b.id))
      .map((assistant) => ({
        id: assistant.id,
        name: assistant.name,
        sign: SIGNS[assistant.id] ?? ">_",
        assistant,
      })),
    OTHER,
  ];
}

/** The way that a connected app came in by, to connect it again or to read about its plugin. */
export function wayInOf(app: HomeApp, sign: string): WayIn {
  const assistant = assistantOf(app);
  return { id: assistant.id, name: app.displayName, sign, assistant };
}

export const hasPlugin = (way: WayIn): boolean => Object.hasOwn(PLUGINS, way.id);

const GROUPS: { title: string; holds: (way: WayIn) => boolean }[] = [
  { title: "Chat", holds: (way) => way.assistant?.context === "conversation" },
  { title: "Coding", holds: (way) => way.assistant?.context === "coding" },
  { title: "Agents and others", holds: (way) => way.assistant === null },
];

/**
 * The apps one can connect, by kind. In the pane they stand in two columns: the ones that are
 * connected already are among them, marked, and the others do not say what a press does.
 */
export function WaysIn({
  ways,
  connected,
  onPick,
}: {
  ways: readonly WayIn[];
  connected?: ReadonlySet<string | null>;
  onPick: (way: WayIn) => void;
}) {
  return GROUPS.map(({ title, holds }) => {
    const held = ways.filter(holds);
    if (held.length === 0) return null;
    return (
      <section key={title} className={styles.ways} aria-label={title}>
        <h3>{title}</h3>
        <div>
          {held.map((way) => (
            <button
              key={way.id}
              type="button"
              className={styles.way}
              data-connected={connected?.has(way.id) || undefined}
              aria-haspopup="dialog"
              onClick={() => onPick(way)}
            >
              <AppSign size="card" sign={way.sign} />
              <b>
                {way.name}
                {connected?.has(way.id) && <small>Connected</small>}
              </b>
              {!connected && <span>{hasPlugin(way) ? "Get plugin" : "Connect"}</span>}
            </button>
          ))}
        </div>
      </section>
    );
  });
}

/**
 * The app that connected while the pane waited for it, by the rule of setup. Home's list is read
 * for it, so the app stands on its page too, as the chosen one. A pane for Claude or ChatGPT waits
 * for that app alone, as Home verified it: any other app that connects is named, and it waits on.
 * An app that is allowed in but has not signed in yet is not there: the pane waits on for it too.
 */
function useArrival(waits: boolean, way: WayIn): Pick<Arrival, "app" | "other"> {
  const { refreshApps, showApp } = useHome();
  const [arrived, setArrived] = useState<HomeApp | null>(null);
  const [other, setOther] = useState<HomeApp | null>(null);
  const verified = Object.hasOwn(SIGNS, way.id);
  useEffect(() => {
    if (!waits) return;
    let open = true;
    let timer: number | undefined;
    let baseline: string | null = null;
    let named: string | null = null;
    const opened = Date.now();
    async function poll() {
      // The owner is mostly in the other app now; the first read after the return finds it.
      const apps = document.visibilityState === "visible" ? await refreshApps() : null;
      if (!open) return;
      if (apps && baseline === null) baseline = lastAuthorization(apps);
      else if (apps && baseline !== null) {
        const present = apps.filter((one) => one.session.state !== "signed_out");
        // The expected one first: another app may have connected after it, before this read.
        const app = joinedSince(
          baseline,
          verified ? present.filter((one) => connectedAssistant(one) === way.id) : present
        );
        if (app) {
          setArrived(app);
          showApp(app.id);
          return;
        }
        const stranger = joinedSince(baseline, present);
        if (stranger && stranger.id !== named) {
          named = stranger.id;
          setOther(stranger);
          showApp(stranger.id);
        }
      }
      timer = window.setTimeout(() => void poll(), pollDelay(Date.now() - opened));
    }
    void poll();
    return () => {
      open = false;
      window.clearTimeout(timer);
    };
  }, [waits, verified, way.id, refreshApps, showApp]);
  return { app: arrived, other: arrived ? null : other };
}

/**
 * What the last step waits for: the app's name, and the app itself once it is connected.
 * `other`: another app that connected meanwhile, while the pane waits for Claude or ChatGPT.
 */
type Arrival = { name: string; app: HomeApp | null; other: HomeApp | null };

/** With a name that the app gave itself stands where its access goes. */
function connectedLine(app: HomeApp, expected = true): string {
  const claim = appClaim(app);
  const who =
    claim && !expected ? `An app that calls itself “${app.displayName}”` : app.displayName;
  return [`${who} is connected`, claim].filter(Boolean).join(" · ");
}

function Step({
  number,
  title,
  current = false,
  arrival,
  children,
}: {
  number: number;
  title: string;
  /** The step to take now. */
  current?: boolean;
  arrival?: Arrival;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const done = Boolean(arrival?.app);
  useEffect(() => {
    // The control that had the focus went with the step's content.
    if (done && document.activeElement === document.body) heading.current?.focus();
  }, [done]);
  return (
    <li
      className={styles.step}
      data-done={done || undefined}
      data-current={(current && !done) || undefined}
    >
      <i aria-hidden="true">{done ? "✓" : number}</i>
      <h3 ref={heading} tabIndex={-1} className={styles.focusAnchor}>
        {done ? "Connected" : title}
      </h3>
      {!done && children}
      {arrival && (
        <p className={`${styles.dialogText} ${styles.waits}`} role="status">
          {!arrival.app && <Mark state="working" size={20} />}
          {arrival.app ? connectedLine(arrival.app) : `Waiting for ${arrival.name}`}
        </p>
      )}
      {arrival?.other && (
        <p className={styles.dialogText} role="status">
          {connectedLine(arrival.other, false)}
        </p>
      )}
    </li>
  );
}

/** Where in the other app something is done, and what one finds there. */
function Place({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className={styles.place} role="group" aria-labelledby={id}>
      <span id={id} className={styles.rowMeta}>
        {label}
      </span>
      {children}
    </div>
  );
}

function AddressStep({ way, arrival }: { way: WayIn; arrival?: Arrival }) {
  const { status } = useHome();
  const address = status?.connectorUrl ?? null;
  const where =
    way.id === "claude-ai" ? "Settings › Connectors" : "In its connector or MCP settings";
  return (
    <Step
      number={1}
      title={`Add Evermatter to ${way.assistant ? way.name : "it"}`}
      current
      arrival={arrival}
    >
      {address ? (
        <>
          <Place label={`${where}, if your plan has them`}>
            <p className={styles.press}>{address}</p>
          </Place>
          <CopyButton value={address}>Copy the address</CopyButton>
        </>
      ) : (
        <p className={styles.dialogText}>
          Your address is not available right now. Reload this page in a moment.
        </p>
      )}
    </Step>
  );
}

function InstructionsStep({
  assistant,
  arrived,
}: {
  assistant: Assistant;
  arrived?: HomeApp | null;
}) {
  const { apps, disconnected, levelMessage, levelPending, levels, onLevel } = useHome();
  const view = levelsView(levels);
  const { context } = assistant;
  // An app that is connected again, or that has just arrived, is not another one.
  const others = (apps ?? []).filter(
    (app) => app.id !== arrived?.id && app.displayName !== assistant.name
  );
  return (
    <Step number={2} title="Give it its instructions" current={Boolean(arrived)}>
      <LevelSwitch
        view={view}
        context={context}
        appName={assistant.name}
        others={appsByContext(others, disconnected)[context]}
        pending={levelPending}
        message={levelMessage}
        onChange={(kind, level, revision) => void onLevel(kind, level, revision)}
      />
      <InstructionTexts assistant={assistant} levels={view} />
    </Step>
  );
}

/** Its lines have one copy each: Claude Code takes one command at a time. */
function TypedSteps({ plugin, arrival }: { plugin: TypedPlugin; arrival?: Arrival }) {
  return (
    <ol className={styles.steps}>
      <Step
        number={1}
        title="Run these lines, then sign in"
        current={Boolean(arrival)}
        arrival={arrival}
      >
        <Place label={plugin.place}>
          {plugin.lines.map((line) => (
            <CopyLine key={line} text={line} value={line} label={line} />
          ))}
        </Place>
        <Place label={plugin.signIn.label}>
          <CopyLine
            text={plugin.signIn.line}
            value={plugin.signIn.line}
            label={plugin.signIn.line}
          />
        </Place>
      </Step>
    </ol>
  );
}

function CloudSteps({
  way,
  plugin,
  arrival,
}: {
  way: WayIn;
  plugin: CloudPlugin;
  arrival?: Arrival;
}) {
  const [taken, setTaken] = useState(false);
  const { listing } = plugin;
  // Read again by an owner who has the plugin, no step is the one to take now.
  const main = way.plugin ? "secondary" : "primary";
  const guide = (
    <a href={plugin.guide} className={styles.textLink}>
      Installation guide
    </a>
  );
  const place = (
    <Place label={plugin.place}>
      {plugin.path.map((name, at) => (
        <p key={name} className={at === plugin.path.length - 1 ? styles.press : styles.pass}>
          {name}
        </p>
      ))}
    </Place>
  );
  if (listing) {
    return (
      <ol className={styles.steps}>
        <Step
          number={1}
          title="Add the plugin, then sign in"
          current={Boolean(arrival)}
          arrival={arrival}
        >
          {place}
          <div className={styles.pluginActions}>
            <ButtonLink href={listing} size="row" variant={main}>
              Open the listing
            </ButtonLink>
            {guide}
          </div>
          <a href={plugin.download} className={styles.textLink}>
            Download the plugin, for a workspace administrator
          </a>
        </Step>
      </ol>
    );
  }
  return (
    <ol className={styles.steps}>
      <Step number={1} title="Get the plugin" current={Boolean(arrival) && !taken && !arrival?.app}>
        <div className={styles.pluginActions}>
          <ButtonLink
            href={plugin.download}
            size="row"
            variant={main}
            onClick={() => setTaken(true)}
          >
            Download the plugin
          </ButtonLink>
        </div>
      </Step>
      <Step
        number={2}
        title="Upload it, then sign in"
        current={Boolean(arrival) && taken}
        arrival={arrival}
      >
        {place}
        {guide}
      </Step>
    </ol>
  );
}

function AddPane({ onClose }: { onClose: () => void }) {
  const { apps, connect, disconnected } = useHome();
  const connected = (apps ?? []).filter(({ id }) => !disconnected.has(id));
  return (
    <Modal open onClose={onClose} title="Add an app" placement="side">
      <WaysIn
        ways={waysIn()}
        connected={new Set(connected.map(connectedAssistant))}
        onPick={connect}
      />
    </Modal>
  );
}

function AppPane({ way, onClose }: { way: WayIn; onClose: () => void }) {
  const { connect } = useHome();
  const plugin = hasPlugin(way) ? PLUGINS[way.id] : null;
  const [plain, setPlain] = useState(plugin === null);
  // The plugin of an app that is connected already has nothing to wait for.
  const waits = !way.plugin;
  const { app: arrived, other } = useArrival(waits, way);
  const arrival = waits
    ? { name: way.assistant ? way.name : "your app", app: arrived, other }
    : undefined;
  return (
    <Modal
      open
      onClose={onClose}
      title={
        way.plugin ? `${way.name} plugin` : `Connect ${way.assistant ? way.name : "another app"}`
      }
      lead={<AppSign sign={way.sign} />}
      meta={way.plugin ? undefined : plain ? "Address" : "Plugin"}
      onBack={way.plugin ? undefined : () => connect("add")}
      placement="side"
    >
      {plain || !plugin ? (
        <ol className={styles.steps}>
          <AddressStep way={way} arrival={arrival} />
          <InstructionsStep
            assistant={way.assistant ?? anyAssistant("your app", "conversation")}
            arrived={arrived}
          />
        </ol>
      ) : "lines" in plugin ? (
        <TypedSteps plugin={plugin} arrival={arrival} />
      ) : (
        <CloudSteps way={way} plugin={plugin} arrival={arrival} />
      )}
      {plugin && waits && !arrived && (
        <div className={styles.besideSteps}>
          <Button variant="ghost" size="row" onClick={() => setPlain((value) => !value)}>
            {plain ? "Use the plugin instead" : "Connect without the plugin"}
          </Button>
        </div>
      )}
    </Modal>
  );
}

/** What it takes to connect one app, over whichever page asked for it. */
export function ConnectPane({ app, onClose }: { app: Connectable; onClose: () => void }) {
  return app === "add" ? (
    <AddPane key="add" onClose={onClose} />
  ) : (
    <AppPane key={app.id} way={app} onClose={onClose} />
  );
}
