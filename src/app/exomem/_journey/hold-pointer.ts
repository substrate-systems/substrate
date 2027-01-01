/** By then a step has come in, also one that comes with its page. */
const IN_AFTER_MS = 700;

/**
 * For a step that comes where something else stood: the second click of a double click must not press
 * what stands there now. It goes through to the ground, which must not take the focus out of the
 * new step's field.
 */
export function holdPointer(step: HTMLElement) {
  const ground = step.parentElement!;
  const keepFocus = (event: Event) => event.preventDefault();
  step.style.pointerEvents = "none";
  ground.addEventListener("mousedown", keepFocus);
  setTimeout(() => {
    step.style.removeProperty("pointer-events");
    ground.removeEventListener("mousedown", keepFocus);
  }, IN_AFTER_MS);
}
