import { useEffect } from "react";

/**
 * One focus rule for the factor screens: a target that cannot take keyboard focus on
 * its own (a heading) gets `tabIndex={-1}` first, and every move uses preventScroll.
 */
export function focusElement(element: Element | null) {
  if (!(element instanceof HTMLElement)) return;
  if (!element.matches("input,select,textarea,button,a[href],summary,[tabindex]"))
    element.tabIndex = -1;
  element.focus({ preventScroll: true });
}

/**
 * Rescues a focus that its render dropped: a spent or locked field is disabled and the
 * focus falls to <body>, so it moves to `target` — the step's next way on. A focus
 * already on a live control stays where it is.
 */
export function focusWhenFree(target: () => Element | null) {
  const active = document.activeElement;
  if (active && active !== document.body && !(active as HTMLInputElement).disabled) return;
  focusElement(target());
}

/** A render removes the focused control; wait a frame for the DOM, then rescue. */
export function focusAfterRender(target: () => Element | null) {
  requestAnimationFrame(() => focusWhenFree(target));
}

/** The effect form of `focusWhenFree`: when `moved` turns true, rescue the focus. */
export function useFocusWhenFree(moved: boolean, target: () => Element | null) {
  useEffect(() => {
    if (moved) focusWhenFree(target);
    // `target` reads refs at the moment the flag turns; a new getter each render is fine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moved]);
}
