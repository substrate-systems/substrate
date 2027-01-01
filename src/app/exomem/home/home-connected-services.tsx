"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Switch } from "@/components/exomem/Switch";
import { Collapse } from "@/components/exomem/Transitions";
import { HOME_CONNECTED_SERVICES_ANCHOR } from "@/lib/exomem/home-anchors";
import type { SoundiizSwitch } from "@/lib/exomem/cloud-source-connection-contract";
import { productHref } from "@/lib/exomem/product-href";
import { changeSoundiiz, NOT_RELEASED, readSoundiiz, SignedOutError } from "./home-api";
import { Section } from "./home-chrome";
import { HomeListening } from "./home-listening";
import { behindHash } from "./library-name";
import styles from "./home.module.css";

const SENDS = "Playlists go to Soundiiz when you ask your AI app to send them.";
const NOT_CHANGED = "That did not work, so nothing changed. Try again.";
const UNCONFIRMED =
  "We could not confirm that change. The switch shows what we last knew. Try again.";

type RowProps = {
  csrfToken: string;
  onSignedOut: () => void;
  /** Says whether the row shows, so the section shows only with a row. */
  onShown: (shown: boolean) => void;
};

/** The services a person connects or turns on, in one section that shows only with a row. */
export function HomeConnectedServices({ csrfToken, onSignedOut }: Omit<RowProps, "onShown">) {
  const [listening, setListening] = useState(false);
  const [soundiiz, setSoundiiz] = useState(false);
  const owner = { csrfToken, onSignedOut };
  const shown = listening || soundiiz;
  const jumped = useRef(false);
  useEffect(() => {
    // A link to this section: it has no place on the page until one of its rows shows.
    if (!shown || jumped.current) return;
    jumped.current = true;
    if (behindHash() === HOME_CONNECTED_SERVICES_ANCHOR)
      document.getElementById(HOME_CONNECTED_SERVICES_ANCHOR)?.scrollIntoView();
  }, [shown]);
  return (
    <Section id={HOME_CONNECTED_SERVICES_ANCHOR} title="Connected services" hidden={!shown}>
      <HomeListening {...owner} onShown={setListening} />
      <HomeSoundiiz {...owner} onShown={setSoundiiz} />
    </Section>
  );
}

/** The switch for sending playlists to Soundiiz. It always shows the state that the server gave. */
function HomeSoundiiz({ csrfToken, onSignedOut, onShown }: RowProps) {
  const [state, setState] = useState<SoundiizSwitch["state"] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [turning, setTurning] = useState<"on" | "off" | null>(null);
  const working = useRef(false);

  /** Reads the switch and shows it. A failed read is null and leaves what is shown. */
  const refresh = useCallback(async () => {
    try {
      const view = await readSoundiiz();
      if (view === NOT_RELEASED) setState(null);
      else if (view.state === "unavailable") return null;
      else setState(view.state);
      return view;
    } catch (error) {
      if (error instanceof SignedOutError) onSignedOut();
      return null;
    }
  }, [onSignedOut]);
  useEffect(() => {
    // The state is set after the answer arrives, not in the effect itself.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);
  useLayoutEffect(() => onShown(state !== null), [state, onShown]);

  if (state === null) return null;

  async function change(on: boolean) {
    if (working.current) return;
    working.current = true;
    setTurning(on ? "on" : "off");
    setFailure(null);
    try {
      const changed = await changeSoundiiz(on, csrfToken);
      if (changed) setState(changed.state);
      // Without an answer the change may still have been made. After an "off", Home hides the switch
      // when this account is no longer offered it.
      if (changed?.state === "on") return;
      const now = await refresh();
      if (changed || now === NOT_RELEASED) return;
      if (now === null) setFailure(UNCONFIRMED);
      else if (now.state !== (on ? "on" : "off")) setFailure(NOT_CHANGED);
    } catch (error) {
      if (error instanceof SignedOutError) onSignedOut();
    } finally {
      working.current = false;
      setTurning(null);
    }
  }

  return (
    <>
      <Switch
        surface="panel"
        label="Send playlists to Soundiiz"
        description={`${turning ? `Turning ${turning}…` : state === "on" ? "On." : "Off."} ${SENDS}`}
        checked={state === "on"}
        busy={turning !== null}
        onChange={(on) => void change(on)}
      />
      <div className={styles.inlineStatus}>
        <a className={styles.inlineButton} href={productHref("/exomem/privacy#providers")}>
          What Soundiiz gets
        </a>
      </div>
      <Collapse open={failure !== null}>
        <div className={styles.inlineStatus} role="alert">
          {failure}
        </div>
      </Collapse>
    </>
  );
}
