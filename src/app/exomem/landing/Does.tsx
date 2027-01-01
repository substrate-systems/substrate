import type { CSSProperties, ReactNode } from "react";
import { AppMark } from "@/components/exomem/AppMark";
import type { AppFamily } from "@/components/exomem/app-names";
import { DotE } from "@/components/exomem/DotE";
import base from "./base.module.css";
import styles from "./Does.module.css";
import { Levels } from "./Levels";
import { Reveal } from "./Reveal";

const SUM = [18, 30, 24, 46, 38, 60, 52, 74, 66, 96];
const APPS: AppFamily[] = ["claude-ai", "chatgpt", "claude-code"];

/** `voice` shows the tile about voice notes, which the product does not do yet: previews only. */
export function Does({ voice = false }: { voice?: boolean }) {
  return (
    <section id="does" className={base.section}>
      <div className={base.width}>
        <h2 className={base.title}>What it does for you</h2>
        <Reveal
          className={`${styles.tiles} ${voice ? styles.withVoice : ""}`}
          each={`.${styles.tile}`}
          current={`.${styles.tile}`}
        >
          <Tile title="Keeps up when plans change" detail="and still knows what was true before">
            <div className={styles.picture}>
              <div className={styles.before}>
                <small>Before</small>
                <s>The flat on Njálsgata</s>
              </div>
              <div className={styles.now}>
                <small>Now, since 12 March</small>
                Hotel Borg
              </div>
            </div>
          </Tile>
          <Tile title="Finds the line in the paper" detail="in a PDF, a photo or a scan">
            <div className={styles.picture}>
              <div className={`brand-evermatter ${styles.paper}`} data-theme="light">
                <i />
                <i />
                <i style={{ width: "86%" }} />
                <div className={styles.found}>Valid until 14 March 2031</div>
                <i style={{ width: "92%" }} />
                <i />
                <i style={{ width: "64%" }} />
              </div>
            </div>
          </Tile>
          {voice && <VoiceTile />}
          <Tile small title="Adds it up" detail="what you spent, read, ran or tasted">
            <div className={`${styles.picture} ${styles.sum}`}>
              {SUM.map((height, index) => (
                <i key={index} style={{ "--h": height, "--i": index } as CSSProperties} />
              ))}
            </div>
          </Tile>
          <Tile small title="Goes with you to every app" detail="Claude, ChatGPT and any MCP app">
            <div className={`${styles.picture} ${styles.apps}`}>
              <DotE />
              {APPS.map((app) => (
                <AppMark key={app} app={app} className={styles.app} />
              ))}
            </div>
          </Tile>
          <Levels className={`${styles.tile} ${styles.wide}`} />
        </Reveal>
      </div>
    </section>
  );
}

function Tile({
  title,
  detail,
  small = false,
  children,
}: {
  title: string;
  detail: string;
  small?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`${styles.tile} ${small ? styles.small : ""}`}>
      {children}
      <h3 className={base.headline}>{title}</h3>
      <p className={base.mono}>{detail}</p>
    </div>
  );
}

const WAVE_BARS = 46;
/** A wave that looks like speech and is the same on every render. */
const WAVE = (() => {
  let seed = 9;
  return Array.from({ length: WAVE_BARS }, (_, index) => {
    seed = (seed * 16807) % 2147483647;
    const swell = Math.sin(((index + 1) / (WAVE_BARS + 1)) * Math.PI);
    return Math.round(14 + 82 * (seed / 2147483647) ** 1.3 * swell ** 0.5);
  });
})();

/** For later: Evermatter does not listen to voice notes and meetings yet. */
function VoiceTile() {
  return (
    <Tile small title="Remembers what was said" detail="voice notes and meetings, to the second">
      <div className={`${styles.picture} ${styles.voice}`}>
        {WAVE.map((height, index) => (
          <i key={index} style={{ height: `${height}%`, "--i": index } as CSSProperties} />
        ))}
      </div>
    </Tile>
  );
}
