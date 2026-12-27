// Bound the click tail even when the browser retires a canceled ID and sends
// no further input. Do not time out a still-held press before its up.
const TERMINAL_TAIL_MS = 500;

// Releasing DOM capture while a press is still down (e.g. Escape) can turn
// its later synthetic click into a click on the canvas's common ancestor.
// This fence has no references to the retired handle or scene. It belongs to
// the old press only: the next press may reach its normal target immediately.
export function suppressExplodedPointerTail(
  view: Window,
  pointerId: number,
  terminal: boolean,
) {
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  let timeout: number | undefined;
  function close() {
    view.clearTimeout(timeout);
    listeners.abort();
  }
  function endPress() {
    terminal = true;
    timeout ??= view.setTimeout(close, TERMINAL_TAIL_MS);
  }
  if (terminal) endPress();
  function consume(event: Event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  view.addEventListener(
    "pointerdown",
    (event) => {
      if (terminal || event.pointerId === pointerId) close();
    },
    capture,
  );
  view.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerId !== pointerId) return;
      if (!terminal && event.buttons & 1) consume(event);
      else endPress(); // Hover can establish that a missed up was terminal.
    },
    capture,
  );
  for (const type of ["pointerup", "pointercancel"] as const)
    view.addEventListener(
      type,
      (event) => {
        if (event.pointerId !== pointerId) return;
        consume(event);
        endPress();
      },
      capture,
    );
  for (const type of ["click", "dblclick"] as const)
    view.addEventListener(
      type,
      (event) => {
        // Keyboard and programmatic clicks do not belong to this press.
        if (
          terminal &&
          event.detail > 0 &&
          (!("pointerId" in event) || event.pointerId === pointerId)
        )
          consume(event);
      },
      capture,
    );
}
