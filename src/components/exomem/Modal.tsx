"use client";

import {
  useLayoutEffect,
  useId,
  useRef,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import styles from "./Modal.module.css";
import { leavePane, openPane } from "./pane-motion";
import { Swap } from "./Transitions";

type ModalProps = {
  open: boolean;
  /** Called on Esc and wherever the caller or the pane offers a way out. */
  onClose: () => void;
  /** The current step's title ("Checking your vault" → "Ready to bring in"). */
  title: string;
  /** The pane only: what stands before the title, such as an app's sign, and a line under it. */
  lead?: ReactNode;
  meta?: ReactNode;
  /** The pane only: the way to the step before this one. */
  onBack?: () => void;
  /** The current step (ask → working → done) is the caller's. */
  children: ReactNode;
  /**
   * `side` is Home's one pane for every detail: at the right of a PC, and a sheet at the foot of
   * a phone. It has its own way out, in the title's row.
   */
  placement?: "center" | "side";
  /** The dialog's own id, for a link or a focus target that names what it holds. */
  id?: string;
  /**
   * It gives way to a dialog of its own and comes back after it: the focus then returns to the
   * control that it stood on, not to the first one.
   */
  keepsPlace?: boolean;
  /**
   * The pane itself takes the focus when it opens. For a pane whose first control is a field that
   * is only one of its ways: on a phone, the keyboard would cover the others.
   */
  atRest?: boolean;
  /**
   * The step shows a code that shows only once, or a step after it still needs that code: a press
   * outside and a pull down, which are easily made by mistake, do not close it. Its buttons, the
   * cross and Esc do. Nor does a press or a pull that began on the step before.
   */
  holds?: boolean;
};

/** Below this the pane is a sheet at the foot, which a finger can pull down. */
const SHEET = "(max-width: 699px)";

/** Whether a press is on the scrim: it reaches the dialog itself, outside its box. */
function onScrim(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const box = event.currentTarget.getBoundingClientRect();
  return (
    event.clientX < box.left ||
    event.clientX > box.right ||
    event.clientY < box.top ||
    event.clientY > box.bottom
  );
}

/** What opened the pane that closed in this frame: a pane that follows it was opened by the same. */
let lastOpener: Element | null = null;

/**
 * The browser gives the focus back to the control that opened the pane. When the change made in
 * the pane has removed that control, the keyboard goes on from the page's title, not from the top
 * of the window. A frame later: the caller, or a pane that opens now, may place the focus first.
 * Safari gives a button no focus on a click, so there the opener is unknown, and nothing moves.
 */
function goOnFromTitle(opener: Element | null) {
  if (!opener || opener.isConnected) return;
  if (document.activeElement !== document.body || document.querySelector("dialog[open]")) return;
  const title = document.querySelector<HTMLElement>("main h1");
  if (!title) return;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

/**
 * A modal dialog over a scrim. The native <dialog> in modal mode makes the page
 * behind it inert, so focus stays inside, and turns Esc into `cancel`.
 */
export function Modal({
  open,
  onClose,
  title,
  lead,
  meta,
  onBack,
  children,
  placement = "center",
  id,
  keepsPlace = false,
  atRest = false,
  holds = false,
}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const side = placement === "side";
  const pressedScrim = useRef(false);
  const stood = useRef<HTMLElement | null>(null);
  const pull = useRef<{ y: number; at: number; by: number } | null>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    const focused = document.activeElement;
    const opener = focused === document.body ? (lastOpener ?? focused) : focused;
    const letGo = side ? openPane(dialog) : undefined;
    if (!dialog.open) dialog.showModal();
    if (atRest) dialog.focus({ preventScroll: true });
    if (keepsPlace && stood.current?.isConnected) stood.current.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement as HTMLElement | null;
      stood.current = dialog.contains(focused) ? focused : null;
      if (side) leavePane(dialog);
      // Close before removal so the browser restores the invoking element.
      if (dialog.open) dialog.close();
      letGo?.();
      lastOpener = opener;
      requestAnimationFrame(() => {
        lastOpener = null;
        goOnFromTitle(opener);
      });
    };
  }, [open, side, keepsPlace, atRest]);

  function startPull(event: PointerEvent<HTMLDivElement>) {
    if (!side || holds || !window.matchMedia(SHEET).matches) return;
    pull.current = { y: event.clientY, at: event.timeStamp, by: 0 };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function movePull(event: PointerEvent<HTMLDivElement>) {
    const dialog = ref.current;
    if (!pull.current || !dialog) return;
    pull.current.by = Math.max(0, event.clientY - pull.current.y);
    dialog.style.translate = `0 ${pull.current.by}px`;
  }

  function endPull(event: PointerEvent<HTMLDivElement>) {
    const dialog = ref.current;
    const pulled = pull.current;
    pull.current = null;
    if (!pulled || !dialog) return;
    const flicked = pulled.by > 24 && pulled.by / (event.timeStamp - pulled.at) > 0.6;
    if (
      event.type === "pointerup" &&
      !holds &&
      (flicked || pulled.by > dialog.getBoundingClientRect().height / 3)
    )
      onClose();
    // The caller may keep the pane open, as it does while a request is on its way.
    requestAnimationFrame(() => {
      if (!dialog.isConnected || !dialog.open) return;
      dialog.style.translate = "";
      dialog.animate?.([{ translate: `0 ${pulled.by}px` }, { translate: "0 0" }], {
        duration: 300,
        easing: "cubic-bezier(0.2, 0.7, 0.2, 1)",
      });
    });
  }

  return (
    <dialog
      ref={ref}
      id={id}
      tabIndex={atRest ? -1 : undefined}
      className={`${styles.modal} ${side ? styles.side : styles.center}`}
      aria-labelledby={titleId}
      data-pane={side || undefined}
      onClose={(event) => {
        // A second Escape can close the native dialog even when the caller still needs it.
        if (open && !event.currentTarget.open) event.currentTarget.showModal();
      }}
      onCancel={(event) => {
        // Esc: the caller decides what closing means for its current step.
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pressedScrim.current = side && !holds && onScrim(event);
      }}
      onClick={(event) => {
        if (pressedScrim.current && !holds && onScrim(event)) onClose();
      }}
    >
      {side ? (
        <>
          <div
            className={styles.header}
            data-back={onBack ? "" : undefined}
            onPointerDown={startPull}
            onPointerMove={movePull}
            onPointerUp={endPull}
            onPointerCancel={endPull}
          >
            {lead}
            <div className={styles.names}>
              <Title id={titleId} title={title} />
              {meta && <p className={styles.meta}>{meta}</p>}
            </div>
          </div>
          <div className={styles.body} data-pane-body>
            {children}
          </div>
          {/* These come last, so that the pane's own first control takes the focus when it opens. */}
          {open && onBack && (
            <button type="button" className={styles.back} aria-label="Back" onClick={onBack}>
              <svg width="9" height="14" viewBox="0 0 8 12" aria-hidden="true">
                <path d="M6.5 1l-5 5 5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </button>
          )}
          {open && (
            <button type="button" className={styles.close} aria-label="Close" onClick={onClose}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path
                  d="M2 2l12 12M14 2L2 14"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          )}
        </>
      ) : (
        <>
          <Title id={titleId} title={title} />
          {children}
        </>
      )}
    </dialog>
  );
}

function Title({ id, title }: { id: string; title: string }) {
  return (
    <h2 id={id} className={styles.title}>
      <Swap k={title}>{title}</Swap>
    </h2>
  );
}
