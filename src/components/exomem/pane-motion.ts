// How Home's pane goes away, and how the page holds still behind it. The pane arrives by CSS
// (Modal.module.css). Its callers unmount it to close it, so what slides out is a copy.

import styles from "./Modal.module.css";

const LEAVE = { duration: 340, easing: "cubic-bezier(0.3, 0, 0.2, 1)", fill: "forwards" } as const;

/** The pane that closed last, so that one that opens in the same moment takes its place. */
let left: { dialog: HTMLDialogElement; at: number } | null = null;
let openedAt = -Infinity;

let holds = 0;
let letPageGo = () => {};

/** The page behind does not scroll, and its scrollbar's place stays empty, so nothing shifts. */
function holdPage() {
  if (holds++ === 0) {
    const root = document.documentElement;
    const gutter = window.innerWidth - root.clientWidth;
    const before = {
      overflow: root.style.overflow,
      gutter: root.style.scrollbarGutter,
      padding: document.body.style.paddingRight,
    };
    root.style.overflow = "hidden";
    root.style.scrollbarGutter = "auto";
    if (gutter > 0) document.body.style.paddingRight = `${gutter}px`;
    letPageGo = () => {
      root.style.overflow = before.overflow;
      root.style.scrollbarGutter = before.gutter;
      document.body.style.paddingRight = before.padding;
    };
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--holds === 0) letPageGo();
  };
}

/** Call before `showModal`. The returned function lets the page scroll again. */
export function openPane(dialog: HTMLDialogElement): () => void {
  const now = performance.now();
  openedAt = now;
  // One step of a flow gives way to the next: the pane stays, and only what it holds changes.
  // The same pane, opened again in the same moment, goes on as it began.
  if (left === null || now - left.at >= 60) delete dialog.dataset.swap;
  else if (left.dialog !== dialog) dialog.dataset.swap = "";
  dialog.style.translate = "";
  return holdPage();
}

/** Call before the dialog closes, while its content is still in the document. */
export function leavePane(dialog: HTMLDialogElement) {
  if (!dialog.open) return;
  const at = performance.now();
  left = { dialog, at };
  if (
    typeof dialog.animate !== "function" ||
    typeof dialog.showPopover !== "function" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return;
  const pulled = dialog.style.translate || "0 0";
  const wake = copyOf(dialog);
  // After the rest of this commit, which may open the next step's pane.
  queueMicrotask(() => {
    if (openedAt >= at) return;
    document.body.append(wake);
    wake.showPopover();
    const [scrim, pane] = wake.children as unknown as [HTMLElement, HTMLElement];
    const body = pane.querySelector("[data-pane-body]");
    if (body) body.scrollTop = Number(pane.dataset.scrolled);
    const sheet = window.matchMedia("(max-width: 699px)").matches;
    const slides = pane.animate(
      [{ translate: pulled }, { translate: sheet ? "0 104%" : "104% 0" }],
      LEAVE
    );
    const fades = scrim.animate([{ opacity: 1 }, { opacity: 0 }], LEAVE);
    void Promise.allSettled([slides.finished, fades.finished]).then(() => wake.remove());
  });
}

function copyOf(dialog: HTMLDialogElement): HTMLElement {
  const wake = document.createElement("div");
  wake.className = styles.wake;
  wake.popover = "manual";
  wake.inert = true;
  wake.setAttribute("aria-hidden", "true");
  const scrim = document.createElement("div");
  scrim.className = styles.wakeScrim;
  const pane = document.createElement("div");
  pane.className = `${styles.modal} ${styles.side} ${styles.leaving}`;
  pane.dataset.scrolled = String(dialog.querySelector("[data-pane-body]")?.scrollTop ?? 0);
  for (const node of dialog.childNodes) pane.append(node.cloneNode(true));

  const kept = dialog.querySelectorAll<HTMLElement>("input, textarea, select, iframe");
  pane.querySelectorAll<HTMLElement>("input, textarea, select, iframe").forEach((copy, index) => {
    const original = kept[index]!;
    if (original instanceof HTMLIFrameElement) {
      // A copied frame would load its page again.
      const place = document.createElement("div");
      place.style.height = `${original.offsetHeight}px`;
      copy.replaceWith(place);
    } else if (!(original instanceof HTMLInputElement && original.type === "file")) {
      // What was typed is no attribute, so a copy starts without it.
      (copy as HTMLInputElement).value = (original as HTMLInputElement).value;
    }
  });
  pane.querySelectorAll("[id]").forEach((element) => element.removeAttribute("id"));
  wake.append(scrim, pane);
  return wake;
}
