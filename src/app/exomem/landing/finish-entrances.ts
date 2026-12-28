/** An element that moves in the page begins the entrances of its styles again: this ends them. */
export function finishEntrances(moved: Element) {
  for (const animation of moved.getAnimations({ subtree: true }))
    if (
      animation instanceof CSSAnimation &&
      Number.isFinite(animation.effect!.getComputedTiming().endTime)
    )
      animation.finish();
}
