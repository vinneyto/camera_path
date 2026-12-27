// Releasing DOM capture while a press is still down (e.g. Escape) can turn
// its later synthetic click into a click on the canvas's common ancestor.
// This fence has no references to the retired handle or scene. It belongs to
// the old press only: the next press may reach its normal target immediately.
export function suppressExplodedPointerTail(
  view: Window,
  pointerId: number,
  released: boolean,
) {
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  function consume(event: Event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  view.addEventListener(
    "pointerdown",
    (event) => {
      if (released || event.pointerId === pointerId) listeners.abort();
    },
    capture,
  );
  view.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerId !== pointerId) return;
      if (!released && event.buttons & 1) consume(event);
      // Ordinary hover ends the fence, even if the old up wasn't delivered.
      else listeners.abort();
    },
    capture,
  );
  view.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== pointerId) return;
      released = true;
      consume(event);
    },
    capture,
  );
  for (const type of ["click", "dblclick"] as const)
    view.addEventListener(
      type,
      (event) => {
        // Keyboard and programmatic clicks do not belong to this press.
        if (
          released &&
          event.detail > 0 &&
          (!("pointerId" in event) || event.pointerId === pointerId)
        )
          consume(event);
      },
      capture,
    );
}
