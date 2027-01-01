"use client";

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/exomem/Button";
import { STORED_READ, STORED_WRITE, storedScope } from "@/lib/exomem/oauth-scopes";
import { Notice } from "@/components/exomem/Notice";
import { Swap } from "@/components/exomem/Transitions";
import { SegmentedSwitch } from "@/components/exomem/SegmentedSwitch";
import {
  INVOLVEMENT_LEVELS,
  involvementLevel,
  type InvolvementLevelKey,
} from "@/components/exomem/involvement-levels";
import { breakCopy, consentCopy, joinedCopy, sentCopy, signedInCopy } from "./copy";
import phone from "@/components/exomem/phone.module.css";
import styles from "./journey.module.css";

export function StepHeading({
  title,
  lede,
  wide = false,
}: {
  title: string;
  lede?: ReactNode;
  /** The title may go past the column, so that an app's name stays on one line with it. */
  wide?: boolean;
}) {
  return (
    <div className={wide ? `${styles.heading} ${styles.headingWide}` : styles.heading}>
      <h1 className={styles.title} tabIndex={-1}>
        <Swap k={title}>{title}</Swap>
      </h1>
      {lede === undefined ? null : <p className={styles.lede}>{lede}</p>}
    </div>
  );
}

/**
 * A quiet text link under a step's controls. `newTab` keeps the step open: a step that holds
 * something in memory only (the invitation's token) must not be left for the link.
 */
export function StepLink({
  href,
  newTab = false,
  children,
}: {
  href: string;
  newTab?: boolean;
  children: ReactNode;
}) {
  return (
    <a
      className={`${styles.stepLink} ${phone.hitArea}`}
      href={href}
      {...(newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      {children}
    </a>
  );
}

/** A line of small text under a step's controls. */
export function StepNote({
  children,
  announce = false,
}: {
  children: ReactNode;
  announce?: boolean;
}) {
  return (
    <p className={styles.note} data-step-status={announce || undefined}>
      {children}
    </p>
  );
}

/**
 * The step's notice: a quiet line around it, or a stronger one (`attention`) for a live state that
 * needs the person now. A failed attempt is one line of text, an alert, so it is announced;
 * `announce` announces a notice card the same way.
 */
export function StepNotice({
  children,
  attention = false,
  alert = false,
  announce = false,
  id,
  visible = true,
}: {
  children: ReactNode;
  /** A hidden notice takes no space. */
  visible?: boolean;
  attention?: boolean;
  alert?: boolean;
  announce?: boolean;
  id?: string;
}) {
  if (!visible) return null;
  return (
    <div
      className={alert ? `${styles.notice} ${styles.errorNotice}` : styles.notice}
      id={id}
      data-step-status={alert || announce || undefined}
    >
      {alert ? (
        children
      ) : (
        <Notice attention={attention} size="flow">
          {children}
        </Notice>
      )}
    </div>
  );
}

type Action = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  working?: boolean;
  /** Disabled while the label counts down a wait. */
  countdown?: boolean;
  /** Large, with a line around it: a second way on, or a main action that waits. */
  bordered?: boolean;
};

/** The step's main action, full width, and its second action under it, quiet unless `bordered`. */
export function StepActions({
  primary,
  secondary,
  primaryType = "button",
}: {
  primary?: Action | null;
  secondary?: Action | null;
  primaryType?: "button" | "submit";
}) {
  if (!primary && !secondary) return null;
  return (
    <div className={styles.actions}>
      {primary ? (
        <div className={styles.primary}>
          <Button
            variant={primary.bordered ? "secondary" : "primary"}
            size="step"
            type={primaryType}
            onClick={primaryType === "submit" ? undefined : primary.onClick}
            disabled={primary.disabled}
            working={primary.working}
            countdown={primary.countdown}
          >
            {primary.label}
          </Button>
        </div>
      ) : null}
      {secondary ? (
        <div className={secondary.bordered ? styles.primary : undefined}>
          <Button
            variant={secondary.bordered ? "secondary" : "ghost"}
            size="step"
            onClick={secondary.onClick}
            disabled={secondary.disabled}
            working={secondary.working}
          >
            {secondary.label}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The ended step's lede (Journey board). It names resubscribing, and the friend price that
 * comes back with it, only while checkout can start; it names the export only while the
 * export flag is on (design.md (s) and (af)).
 */
export function endedLede({
  until,
  app,
  exportOffered,
  checkoutAvailable,
  inviter,
}: {
  until: string;
  app: string;
  exportOffered: boolean;
  checkoutAvailable: boolean;
  inviter: string | null;
}): string {
  const copy = breakCopy.ended;
  if (!checkoutAvailable) return copy.ledeWithoutCheckout(until, exportOffered);
  return (
    (exportOffered ? copy.lede(until, app) : copy.ledeWithoutExport(until, app)) +
    (inviter ? copy.friendBack(inviter) : "")
  );
}

/**
 * The ended step's actions (Journey board): "Resubscribe", the checkout Home's ended banner
 * starts, and the export action under it. Without a checkout to start, the export action
 * is the step's only action (design.md (af)).
 */
export function EndedActions({
  resubscribe,
  exportMemory,
}: {
  /** The page's checkout, or null when the account cannot start one now. */
  resubscribe: { subscribe: () => Promise<void>; opening: boolean } | null;
  exportMemory: Action;
}) {
  return resubscribe ? (
    <StepActions
      primary={{
        label: breakCopy.ended.resubscribe,
        working: resubscribe.opening,
        onClick: () => void resubscribe.subscribe(),
      }}
      secondary={{ ...exportMemory, bordered: true }}
    />
  ) : (
    <StepActions primary={exportMemory} />
  );
}

/** What a step changes and what it leaves, each under its label. */
export function FactsCard({ facts }: { facts: readonly (readonly [string, string])[] }) {
  return (
    <dl className={styles.facts}>
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A friend's note on their invitation, and their name under it. */
export function InviteNote({ note, by }: { note: string; by: string }) {
  return (
    <figure className={styles.inviteNote}>
      <blockquote className={styles.inviteNoteText}>“{note}”</blockquote>
      <figcaption className={styles.inviteNoteBy}>{by}</figcaption>
    </figure>
  );
}

/** What an invitation costs: who it is from, the amount, and how long it lasts. */
export function PriceCard({
  label,
  main,
  was,
  note,
}: {
  label: string;
  main: string;
  was: string | null;
  note: string;
}) {
  return (
    <div className={`${styles.panel} ${styles.price}`}>
      <span className={styles.priceLabel}>{label}</span>
      <div className={styles.priceRow}>
        <span className={styles.priceMain}>{main}</span>
        {was ? <s className={styles.priceWas}>{was}</s> : null}
      </div>
      <span className={styles.priceNote}>{note}</span>
    </div>
  );
}

/** Opens an address outside Exomem in a new tab ("Open Claude ↗", "Status page ↗"). */
export function openElsewhere(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}

/** How many characters of an address's local part stay visible however long its domain is. */
const KEPT_LOCAL_CHARACTERS = 6;

/**
 * "Signed in as … · Switch account". The header names the account too, so a desktop repeats it
 * only on some steps (`onDesktop`); on a phone it is the way to switch.
 */
export function SignedInLine({
  email,
  onSwitch,
  onDesktop,
}: {
  email: string;
  onSwitch: () => void;
  onDesktop: boolean;
}) {
  // At most two lines at any email length: the line breaks only before "Switch account",
  // and an address too long for its line gives way, its local part first, then its domain.
  // The local part keeps room for its first characters, so a long domain cannot hide whose
  // account this is. The text keeps the whole address for screen readers, and the title
  // shows it on hover (design.md (ai)).
  const at = email.lastIndexOf("@");
  const local = at < 0 ? email : email.slice(0, at);
  const domain = at < 0 ? "" : email.slice(at);
  // Firefox before 125 has no Intl.Segmenter; code points only count a combined letter twice.
  const characters =
    typeof Intl.Segmenter === "function"
      ? Array.from(new Intl.Segmenter().segment(local)).length
      : Array.from(local).length;
  const longLocal = characters > KEPT_LOCAL_CHARACTERS;
  return (
    <div
      className={onDesktop ? styles.signedIn : `${styles.signedIn} ${styles.phoneOnly}`}
      title={email}
    >
      <span className={styles.signedInWho}>
        <span className={styles.signedInFixed}>{signedInCopy.prefix}</span>
        <span className={styles.signedInAddress}>
          <span
            className={longLocal ? styles.signedInLocal : styles.signedInLocalWhole}
            style={longLocal ? { minWidth: `${KEPT_LOCAL_CHARACTERS}ch` } : undefined}
          >
            {local}
          </span>
          <span className={styles.signedInDomain}>{domain}</span>
        </span>
        <span className={styles.signedInFixed}>{signedInCopy.separator}</span>
      </span>
      <button
        type="button"
        className={`${styles.inlineButton} ${phone.hitArea}`}
        onClick={onSwitch}
      >
        {signedInCopy.switchAccount}
      </button>
    </div>
  );
}

/** Something live is happening elsewhere and this page waits for it: a blinking amber dot. */
export function WaitNote({ children }: { children: ReactNode }) {
  return (
    <div className={`${styles.statusLine} ${styles.waiting}`} data-step-status>
      <span className={styles.dot} aria-hidden="true" />
      {children}
    </div>
  );
}

/** A settled, current state: a still amber dot. */
export function DoneLine({ children }: { children: ReactNode }) {
  return (
    <div className={styles.statusLine}>
      <span className={styles.dot} aria-hidden="true" />
      {children}
    </div>
  );
}

/** Where the email goes or went, with the way back to another address. */
export function SentLine({
  email,
  sending,
  onChange,
}: {
  email: string;
  /** The server has not answered yet, so nothing was sent for certain. */
  sending: boolean;
  onChange: () => void;
}) {
  return (
    <div className={`${styles.panel} ${styles.sent}`}>
      <span className={styles.sentWhere} data-step-status>
        <span className={styles.sentLabel}>{sending ? sentCopy.sendingTo : sentCopy.sentTo}</span>{" "}
        <span className={styles.sentAddress} title={email}>
          {email}
        </span>
      </span>
      <button type="button" className={styles.sentChange} onClick={onChange}>
        {sentCopy.change}
      </button>
    </div>
  );
}

/** A host too long for its line breaks after a dot where it can. */
function Host({ name }: { name: string }) {
  return name.split(/(?<=\.)/).map((label, index) => (
    <Fragment key={index}>
      {index > 0 ? <wbr /> : null}
      {label}
    </Fragment>
  ));
}

/**
 * What the app may do, from the scopes the request names (the read and the write
 * scope, the OAuth server's documented scope set). Read-only accounts keep
 * the save line, struck, with "paused".
 */
export function ScopesCard({
  scopes,
  readOnly,
  destination,
  claimedName,
  vouchedHost,
}: {
  scopes: string[];
  readOnly: boolean;
  /** Where the answer goes: the one fact about the app that it cannot make up. */
  destination: string;
  /** The app's name when it is the app's own claim. */
  claimedName: string | null;
  /** A CIMD client's verified host: what Exomem actually vouched for. */
  vouchedHost: string | null;
}) {
  // Either spelling of a scope names the same permission.
  const named = new Set(scopes.map(storedScope));
  const read = named.has(STORED_READ);
  const write = named.has(STORED_WRITE);
  const { scopes: copy } = consentCopy;
  return (
    <ul className={`${styles.panel} ${styles.scopes}`}>
      {read ? <ScopeLine text={copy.recall} /> : null}
      {write ? <ScopeLine text={copy.save} paused={readOnly} /> : null}
      {read ? <ScopeLine text={copy.why} /> : null}
      <li className={styles.scopeFootnote}>
        {copy.footnote}
        {/* Each value stays in a box of its own, so that a name made to read like the next line,
            or to draw over it, stays a name. */}
        <dl className={styles.origin}>
          <dt>{consentCopy.origin.destination}</dt>
          <dd>
            <Host name={destination} />
          </dd>
          {claimedName === null ? null : (
            <>
              <dt>{consentCopy.origin.claimedName}</dt>
              <dd>
                <bdi>“{claimedName}”</bdi>
              </dd>
            </>
          )}
          {vouchedHost === null ? null : (
            <>
              <dt>{consentCopy.origin.vouchedHost}</dt>
              <dd>
                <Host name={vouchedHost} />
              </dd>
            </>
          )}
        </dl>
      </li>
    </ul>
  );
}

function ScopeLine({ text, paused = false }: { text: string; paused?: boolean }) {
  return (
    <li className={paused ? `${styles.scope} ${styles.scopePaused}` : styles.scope}>
      <span className={styles.scopeText}>{text}</span>
      {paused ? <span className={styles.scopeNote}>{consentCopy.scopes.paused}</span> : null}
    </li>
  );
}

export type Choice = {
  key: string;
  name: string;
  also: string;
  glyph: string;
  cta: string;
  /** What a tap does, for a phone, which has no room for the words of `cta`. */
  sign?: { mark: string; phoneOnly: boolean };
  /** Already connected to this Exomem. */
  current: boolean;
  onPick: () => void;
};

export function ChoiceList({ choices }: { choices: Choice[] }) {
  return (
    <div className={styles.choices}>
      {choices.map((choice) => (
        <button key={choice.key} type="button" className={styles.choice} onClick={choice.onPick}>
          <span className={styles.choiceGlyph} aria-hidden="true">
            {choice.glyph}
          </span>
          <span className={styles.choiceText}>
            <span className={styles.choiceName}>{choice.name}</span>
            <span className={styles.choiceAlso}>{choice.also}</span>
          </span>
          <span
            className={choice.current ? `${styles.choiceCta} ${styles.current}` : styles.choiceCta}
          >
            <span className={choice.sign ? styles.choiceWords : undefined}>{choice.cta}</span>
            {choice.sign ? (
              <span
                className={choice.sign.phoneOnly ? styles.phoneOnly : undefined}
                aria-hidden="true"
              >
                {` ${choice.sign.mark}`}
              </span>
            ) : null}
          </span>
        </button>
      ))}
    </div>
  );
}

const COPIED_MS = 1800;
const COUNT = new Intl.NumberFormat("en-GB");

/** Pick a level, read what it does, copy its instructions (the joined step for an app without the plugin). */
export function LevelTune({
  level,
  onLevel,
  saveNote = null,
}: {
  level: InvolvementLevelKey;
  onLevel: (level: InvolvementLevelKey) => void;
  /** Whether the pick was saved, in words; one quiet line, so the step still fits a phone. */
  saveNote?: string | null;
}) {
  const current = involvementLevel(level);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );
  const copy = () => {
    navigator.clipboard?.writeText(current.block).then(
      () => {
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), COPIED_MS);
      },
      () => {
        // Refused: the block stays on the page, and Home shows it in full.
      }
    );
  };
  return (
    <div className={styles.tune}>
      <SegmentedSwitch
        label={joinedCopy.levelsLabel}
        options={INVOLVEMENT_LEVELS.map((option) => ({ value: option.key, label: option.label }))}
        value={level}
        onChange={(next) => {
          setCopied(false);
          onLevel(next);
        }}
        description={current.description}
      />
      {/* Whether the pick was saved. Its line stays, so that the step holds still. */}
      <p className={styles.saveNote} data-step-status>
        {saveNote ?? "\u00a0"}
      </p>
      <div className={styles.block}>
        <div className={styles.blockHead}>
          <span>{joinedCopy.instructions(current.label)}</span>
          <span className={styles.blockCount}>
            {joinedCopy.characters(COUNT.format(current.block.length))}
          </span>
        </div>
        <div className={styles.blockText}>{current.block}</div>
        <p className={styles.pasteHint}>{joinedCopy.paste}</p>
        <div>
          <Button size="copy" onClick={copy} aria-live="polite">
            {copied ? joinedCopy.copied : joinedCopy.copy}
          </Button>
        </div>
      </div>
    </div>
  );
}
