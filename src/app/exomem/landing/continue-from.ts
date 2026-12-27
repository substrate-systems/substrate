/** The keyboard goes on from a part of the page, as it does after a plain fragment link. */
export function continueFrom(part: HTMLElement) {
  part.tabIndex = -1;
  part.focus({ preventScroll: true });
}
