/** Brings a row's button to its middle, where the row scrolls sideways under the thumb. */
export function centreInRow(row: HTMLElement, index: number, smooth: boolean) {
  const button = row.children[index];
  if (!button || row.scrollWidth <= row.clientWidth + 4) return;
  const own = row.getBoundingClientRect();
  const box = button.getBoundingClientRect();
  row.scrollBy({
    left: box.left + box.width / 2 - (own.left + own.width / 2),
    behavior: smooth ? "smooth" : "auto",
  });
}
