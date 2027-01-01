import { type CSSProperties, type ReactNode, useState } from "react";
import { type HomePage, homePageTitle, PageIcon } from "./home-frame";
import pages from "./home-pages.module.css";
import styles from "./home.module.css";
import grey from "./home-placeholders.module.css";

/**
 * How far the CSS animation of what stands in this place now has come, in milliseconds: 0 when
 * nothing stands there yet, null when it is over. What takes the place goes on from there, so that
 * nothing comes in twice.
 */
export function comeSoFar(place: string): number | null {
  const before = document.querySelector(place);
  if (!before) return 0;
  const coming = before.getAnimations?.().find((way) => "animationName" in way);
  if (!coming) return null;
  // Its time counts from its own start, and it may itself have gone on from an earlier one.
  const since = parseFloat(getComputedStyle(before).getPropertyValue("--since")) || 0;
  return Number(coming.currentTime) - since;
}

export const goesOnFrom = (since: number | null) =>
  since === null ? undefined : ({ "--since": `${-since}ms` } as CSSProperties);

/**
 * Grey in the shape of what loads. A page of Home loads in steps, and the grey of the next step
 * takes the place of the first one's.
 */
export function Grey({
  first = false,
  className = "",
  children,
}: {
  /** Of a page of which nothing is known yet: nothing stands before it. */
  first?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [since] = useState(() => (first ? 0 : comeSoFar("[data-grey]")));
  return (
    <div
      className={since === null ? className : `${className} ${grey.waits}`}
      style={goesOnFrom(since)}
      aria-hidden="true"
      data-grey
    >
      {children}
    </div>
  );
}

/**
 * A grey bar in the room of one line of text: the line has the font of the words that will stand
 * there, so it is as high as they are. It is always inside a part that is hidden from a screen
 * reader, which hears one sentence instead.
 */
export function Line({ width }: { width: number }) {
  return (
    <span className={grey.line} style={{ width }}>
      {"\u00a0"}
    </span>
  );
}

function Block({ height, radius }: { height: number; radius: number }) {
  return <div className={grey.block} style={{ height, borderRadius: radius }} />;
}

/** The apps of a row or of a tile: how many there are is not known yet, so they are three. */
function Apps({ of, sign }: { of: string; sign: "tile" | "dock" }) {
  return [0, 1, 2].map((app) => (
    <span key={app} className={of}>
      <span className={`${styles.sign} ${styles[`sign_${sign}`]}`} />
      <b>
        <Line width={56} />
      </b>
      <span>
        <Line width={40} />
      </span>
    </span>
  ));
}

/** "Add", beside the headline of Overview. */
export function AddPlaceholder() {
  return (
    <Grey first className={`${styles.importEntry} ${grey.add}`}>
      <Block height={50} radius={10} />
    </Grey>
  );
}

function Rows({ titles }: { titles: readonly number[] }) {
  return titles.map((width, row) => (
    <div key={row} className={styles.row}>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>
          <Line width={width} />
        </span>
      </span>
      <span className={styles.rowValue}>
        <Line width={64} />
      </span>
    </div>
  ));
}

/** The apps in Overview's tile, while their list is on its way. */
export function TileAppsPlaceholder({ first }: { first?: boolean }) {
  return (
    <Grey first={first} className={pages.apps}>
      <Apps of={pages.app} sign="tile" />
    </Grey>
  );
}

/** A tile's title, with the room of the arrow that comes when the tile can be opened. */
function TileHead({ page }: { page: Exclude<HomePage, "overview"> }) {
  return (
    <div className={pages.tileHead}>
      <PageIcon page={page} />
      <h2>{homePageTitle(page)}</h2>
      <span className={`${pages.tileGo} ${grey.away}`} />
    </div>
  );
}

/** Overview's two tiles, whose titles are known before anything else is. */
function TilesPlaceholder() {
  return (
    <div className={pages.tiles} aria-hidden="true" data-entering>
      <div className={pages.tile}>
        <TileHead page="apps" />
        <div className={pages.tileBody}>
          <TileAppsPlaceholder first />
        </div>
      </div>
      <div className={`${pages.tile} ${pages.tileStrip}`}>
        <TileHead page="settings" />
        <Grey first className={pages.stripBody}>
          <Line width={90} />
          <Line width={130} />
        </Grey>
      </div>
    </div>
  );
}

function Level() {
  return (
    <div className={styles.level}>
      <Block height={42} radius={9} />
      <div className={styles.levelDescription}>
        <Line width={220} />
      </div>
    </div>
  );
}

/** The switch of "How much it joins in", with the line that explains it. */
export function LevelPlaceholder() {
  return (
    <Grey>
      <Level />
    </Grey>
  );
}

/** The line under Overview's title. */
export function StatusPlaceholder() {
  return (
    <Grey className={pages.status}>
      <Line width={190} />
    </Grey>
  );
}

/** The sizes of storage to choose from. */
export function PacksPlaceholder() {
  return (
    <Grey first className={grey.packs}>
      {[0, 1, 2].map((pack) => (
        <Block key={pack} height={76} radius={11} />
      ))}
    </Grey>
  );
}

/** The row of apps with the panel of the first one. Not every Home has levels to choose. */
export function AppsPlaceholder({ levels, first }: { levels: boolean; first?: boolean }) {
  return (
    <Grey first={first}>
      <div className={pages.dock}>
        <Apps of={pages.docked} sign="dock" />
      </div>
      <div className={`${styles.panel} ${pages.appPanel}`}>
        <div className={pages.two}>
          {levels && (
            <div>
              <div className={styles.sectionTitle}>
                <Line width={170} />
              </div>
              <Level />
            </div>
          )}
          <div>
            <Rows titles={[70, 100, 90]} />
          </div>
        </div>
      </div>
    </Grey>
  );
}

function SettingsPlaceholder() {
  return (
    <Grey first className={pages.settings}>
      {[[80, 140, 90, 130], [110, 60, 90], [60, 150], [80]].map((titles, panel) => (
        <div key={panel} className={styles.panel}>
          <div className={styles.sectionTitle}>
            <Line width={100} />
          </div>
          <Rows titles={titles} />
        </div>
      ))}
    </Grey>
  );
}

/** What stands on a page of Home until Home knows whose it is and how it does. */
export function PagePlaceholder({
  page,
  levels,
}: {
  /** The pages of a memory have their own (library-loading.tsx), because they differ in shape. */
  page: Exclude<HomePage, "library" | "collections" | "plans">;
  levels: boolean;
}) {
  if (page === "apps") return <AppsPlaceholder levels={levels} first />;
  if (page === "settings") return <SettingsPlaceholder />;
  return <TilesPlaceholder />;
}
