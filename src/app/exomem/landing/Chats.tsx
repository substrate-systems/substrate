"use client";

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { AppMark } from "@/components/exomem/AppMark";
import { DotE } from "@/components/exomem/DotE";
import { useDrawing, usePointField } from "@/components/exomem/point-field/PointFieldProvider";
import { clamp01 } from "@/components/exomem/point-field/math";
import { sticks } from "@/components/exomem/point-field/sticks";
import { topics, type Topics } from "@/components/exomem/point-field/drawings/topics";
import { CLIENT_FAMILY_NAMES } from "@/lib/exomem-hosted/client-platforms";
import base from "./base.module.css";
import styles from "./Chats.module.css";
import { namesIn } from "./own-words";
import { AppSays, MemoryNote, YouSay } from "./said";
import { dateOf, TOPICS, type Chat, type DemoApp } from "./story";

const CHATS = TOPICS.flatMap(({ told, asked }) => [told, asked]);
/** The visitor's own chat comes after the others. */
const CARDS = CHATS.length + 1;
const OWN = CHATS.length;
const OWN_TOPIC = TOPICS.length;
const OWN_WHEN = { when: "Today", later: "your turn" };
const NAMES = [...TOPICS.map(({ names }) => names), ["", "", "", ""]];
/** From this width the names have room beside the card. */
const BESIDE = 1180;

export function Chats() {
  const section = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const stack = useRef<HTMLDivElement>(null);
  const when = useRef<HTMLParagraphElement>(null);
  const ownLit = useRef(false);
  const [current, setCurrent] = useState(0);
  const field = usePointField();
  const drawingRef = useDrawing((field) =>
    topics(field, {
      element: stage.current!,
      sticksIn: section.current!,
      card: stack.current!,
      names: NAMES,
      beside: BESIDE,
    })
  );

  useEffect(() => {
    if (!field) return;
    const cards = [...stack.current!.children] as HTMLElement[];
    const part = (card: HTMLElement, index: number) =>
      card.querySelectorAll(`.${styles.turn}`)[index].getBoundingClientRect();
    let at = 0;
    let away = true;
    let shown = 0;

    return field.follow(() => {
      if (!sticks(stage.current!)) {
        // The chats stand one after another, all of them readable.
        for (const card of cards) card.removeAttribute("style");
        away = true;
        return false;
      }
      const box = section.current!.getBoundingClientRect();
      const { height } = field;
      if (box.top > height * 1.2 || box.bottom < -height * 0.2) {
        away = true;
        return false;
      }
      const goal = clamp01(-box.top / (box.height - height)) * (CARDS - 0.45);
      at = away || field.reduced ? goal : at + (goal - at) * 0.17;
      if (Math.abs(goal - at) < 0.0004) at = goal;
      away = false;

      const narrow = field.width < BESIDE;
      // The first chat comes up from under the first screen.
      const coming = clamp01(box.top / (height * 0.62));
      when.current!.style.opacity = String(narrow ? clamp01(1 - coming * 2.2) : 1);
      const lift = stack.current!.offsetTop - (narrow ? 44 : 26);
      const topic = drawingRef.current;

      cards.forEach((card, i) => {
        const past = at - i;
        let y = 0;
        let scale = 1;
        let opacity = 1;
        if (past < 0) {
          const up = clamp01(1 + past / 0.52);
          y = (1 - up) ** 2.2 * height * 0.92;
          opacity = up <= 0 ? 0 : 1;
        } else if (past > 1) {
          const off = clamp01((past - 1) / 0.4);
          y = narrow ? -10 - off * 8 : -30 - off * 16;
          scale = 0.945 - off * 0.03;
          opacity = 0.14 * (1 - off);
        } else if (past > 0.48) {
          const back = clamp01((past - 0.48) / 0.52);
          y = -back * (narrow ? 10 : 30);
          scale = 1 - back * 0.055;
          opacity = 1 - 0.86 * back;
        }
        if (!i) y -= coming * lift;
        card.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
        card.style.opacity = opacity.toFixed(3);
        card.style.pointerEvents = opacity < 0.5 ? "none" : "";

        const chat = CHATS[i] as Chat | undefined;
        const answered = past > (chat?.source ? 0.13 : 0.1);
        card.toggleAttribute("data-said", past > -0.3);
        const news = answered !== card.hasAttribute("data-answered");
        card.toggleAttribute("data-answered", answered);
        if (!chat || !topic) return;
        const about = i >> 1;
        const first = topic.pointOf(about);
        if (!chat.source) topic.kept[about] = answered;
        if (!news || !answered || field.reduced || !field.shows(topic)) return;
        if (!chat.source) field.fly(part(card, 0), first, 34);
        else
          for (let name = 0; name < 4; name++)
            field.fly(
              pointBox(field.points[first + name]),
              () => {
                const answer = part(card, 1);
                return { x: answer.left + 18, y: answer.top + 16 };
              },
              8,
              name * 80
            );
      });

      const now = Math.max(0, Math.min(CARDS - 1, Math.floor(at + 0.22)));
      if (topic) {
        topic.shown = Math.min(OWN_TOPIC, now >> 1);
        if (now === OWN) topic.lit = ownLit.current ? OWN_TOPIC : -1;
        else topic.lit = CHATS[now].source && at - now > -0.1 ? now >> 1 : -1;
      }
      if (now !== shown) {
        shown = now;
        setCurrent(now);
      }
      return at !== goal;
    });
  }, [field, drawingRef]);

  /** A keyboard reaches the visitor's own chat before the page has scrolled to it. */
  function comeToOwn() {
    if (!sticks(stage.current!)) return;
    const { top, height } = section.current!.getBoundingClientRect();
    const end = scrollY + top + height - innerHeight;
    if (Math.abs(end - scrollY) > innerHeight * 0.4) scrollTo({ top: end, behavior: "instant" });
  }

  const label = current === OWN ? OWN_WHEN : CHATS[current];
  return (
    <section ref={section} id="talk" className={styles.talk} aria-label="Told once, asked later">
      <div ref={stage} className={styles.stage}>
        <p ref={when} className={styles.when} aria-hidden="true">
          <span key={`${current} when`}>{label.when}</span>
          {label.later && <span key={`${current} later`}>{label.later}</span>}
        </p>
        <div ref={stack} className={styles.stack}>
          {CHATS.map((chat) => (
            <article key={chat.you} className={styles.chat}>
              <ChatHead app={chat.app} />
              <div className={styles.said}>
                <p className={styles.date}>
                  {chat.when}
                  {chat.later && `, ${chat.later}`}
                </p>
                <YouSay file={chat.file} className={styles.turn}>
                  {chat.you}
                </YouSay>
                <AppSays app={chat.app} className={styles.turn}>
                  {chat.source && <MemoryNote>{chat.source}</MemoryNote>}
                  <p>{chat.answer}</p>
                  {!chat.source && <MemoryNote>Kept in Evermatter</MemoryNote>}
                </AppSays>
              </div>
              <div className={styles.compose} aria-hidden="true">
                <span>Message {CLIENT_FAMILY_NAMES[chat.app]}</span>
                <span className={styles.send}>
                  <UpArrow />
                </span>
              </div>
            </article>
          ))}
          <OwnChat drawingRef={drawingRef} litRef={ownLit} onFocus={comeToOwn} />
        </div>
      </div>
    </section>
  );
}

function ChatHead({ app }: { app: DemoApp }) {
  return (
    <header className={styles.head}>
      <AppMark app={app} />
      <b>{CLIENT_FAMILY_NAMES[app]}</b>
      <span className={styles.connected}>
        <DotE />
        <span>
          <span className={styles.long}>Evermatter is </span>connected
        </span>
      </span>
    </header>
  );
}

function UpArrow() {
  return (
    <svg viewBox="0 0 22 22" aria-hidden="true">
      <path d="M11 17.5V4.5M5.5 10L11 4.5l5.5 5.5" />
    </svg>
  );
}

const pointBox = (point: { x: number; y: number }) => ({
  left: point.x - 4,
  top: point.y - 4,
  width: 8,
  height: 8,
});

/** `key` is new for every entry, so a new conversation does not reuse the rows of the last one. */
type Entry = { key: string } & Said;
type Said =
  | { by: "you"; text: string }
  | { by: "app"; text: string; note?: string; noteFirst?: boolean }
  | { by: "time"; text: string };

/** The visitor's turn: whatever is typed stays in this component and goes nowhere. */
function OwnChat({
  drawingRef,
  litRef,
  onFocus,
}: {
  drawingRef: RefObject<Topics | null>;
  litRef: RefObject<boolean>;
  onFocus: () => void;
}) {
  const app: DemoApp = "claude-ai";
  const field = usePointField();
  const input = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const turn = useRef(0);
  const [entries, setEntries] = useState<Entry[]>([]);

  useEffect(
    () => () => {
      turn.current += 1;
    },
    []
  );
  useEffect(() => {
    if (entries.length > 2)
      log.current!.scrollTo({ top: 1e4, behavior: field?.reduced ? "auto" : "smooth" });
  }, [entries, field]);

  async function say(sentence: string) {
    const mine = ++turn.current;
    /** Waits, and says whether this sentence is still the last one. */
    const pause = async (ms: number) => {
      await new Promise((resolve) => setTimeout(resolve, field?.reduced ? 0 : ms));
      return mine === turn.current;
    };
    const add = (said: Said) =>
      setEntries((entries) => [...entries, { ...said, key: `${mine} ${entries.length}` }]);
    const topic = drawingRef.current;
    const onStage = () => field && topic && field.shows(topic);
    const names = namesIn(sentence);
    const point = topic?.pointOf(OWN_TOPIC) ?? 0;

    litRef.current = false;
    setEntries([{ by: "you", text: sentence, key: `${mine} 0` }]);
    if (!(await pause(650))) return;
    if (!names)
      return add({
        by: "app",
        text: "Hi! Nothing to keep in that one. Try something you would like to have back later.",
      });
    if (topic) {
      topic.kept[OWN_TOPIC] = false;
      topic.names[OWN_TOPIC] = [names[0], names[1] ?? "", "", ""];
    }
    if (onStage()) field!.fly(log.current!.firstElementChild!.getBoundingClientRect(), point, 34);
    add({ by: "app", text: "Got it.", note: "Kept in Evermatter" });
    if (!(await pause(700))) return;
    if (topic) topic.kept[OWN_TOPIC] = true;
    field?.wake();
    if (!(await pause(1300))) return;
    add({ by: "time", text: "Months later, in a new chat" });
    if (!(await pause(600))) return;
    add({ by: "you", text: `What did I say about ${names[0]}?` });
    if (!(await pause(800))) return;
    litRef.current = true;
    const today = new Date();
    add({
      by: "app",
      text: `“${sentence}”`,
      note: `You said it on ${dateOf({ month: today.getMonth(), day: today.getDate() })}`,
      noteFirst: true,
    });
    if (onStage())
      field!.fly(
        pointBox(field!.points[point]),
        () => {
          const answer = log.current!.lastElementChild!.getBoundingClientRect();
          return { x: answer.left + 18, y: answer.top + 16 };
        },
        22
      );
    if (await pause(4200)) litRef.current = false;
    field?.wake();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const sentence = input.current!.value.trim();
    if (!sentence) return input.current!.focus();
    input.current!.value = "";
    void say(sentence);
  }

  return (
    <article className={`${styles.chat} ph-no-capture`}>
      <ChatHead app={app} />
      <div className={styles.said}>
        <div ref={log} className={styles.own} role="log">
          {!entries.length && (
            <p className={styles.invite}>
              Your turn.
              <br />
              Tell it something.
            </p>
          )}
          {entries.map((entry) =>
            entry.by === "you" ? (
              <YouSay key={entry.key}>{entry.text}</YouSay>
            ) : entry.by === "time" ? (
              <div key={entry.key} className={styles.later}>
                {entry.text}
              </div>
            ) : (
              <AppSays key={entry.key} app={app}>
                {entry.noteFirst && <MemoryNote>{entry.note}</MemoryNote>}
                <p>{entry.text}</p>
                {entry.note && !entry.noteFirst && <MemoryNote>{entry.note}</MemoryNote>}
              </AppSays>
            )
          )}
        </div>
      </div>
      <form className={`${styles.compose} ${styles.live}`} onSubmit={submit} onFocus={onFocus}>
        <input
          ref={input}
          maxLength={90}
          autoComplete="off"
          placeholder={`Message ${CLIENT_FAMILY_NAMES[app]}`}
          aria-label={`Try it: tell ${CLIENT_FAMILY_NAMES[app]} something`}
        />
        <button className={base.iconButton} aria-label="Send">
          <UpArrow />
        </button>
      </form>
      <p className={styles.note}>A demo on this page. Nothing is sent or kept.</p>
    </article>
  );
}
