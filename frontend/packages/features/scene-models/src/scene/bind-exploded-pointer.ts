import { suppressExplodedPointerTail } from "./suppress-exploded-pointer-tail";

/** Bind a captured pointer; a rejected sample rolls back the gesture. */
export function bindExplodedPointer(
  handle: HTMLElement,
  start: PointerEvent,
  sample: (event: PointerEvent) => boolean,
  end: (commit: boolean) => void,
) {
  const doc = handle.ownerDocument;
  const view = doc.defaultView!;
  const { pointerId } = start;
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  let done = false;
  function finish(commit: boolean, terminal = false) {
    if (done) return;
    done = true;
    listeners.abort();
    suppressExplodedPointerTail(view, pointerId, terminal);
    if (handle.hasPointerCapture(pointerId))
      handle.releasePointerCapture(pointerId);
    end(commit);
  }
  function cancel() {
    finish(false);
  }
  function consume(event: Event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  view.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerId !== pointerId) return;
      consume(event);
      if (!(event.buttons & 1)) finish(false, true);
      else if (!sample(event)) cancel();
    },
    capture,
  );
  view.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== pointerId) return;
      consume(event);
      finish(sample(event), true);
    },
    capture,
  );
  view.addEventListener(
    "pointerdown",
    (event) => {
      consume(event);
      cancel();
    },
    capture,
  );
  view.addEventListener(
    "pointercancel",
    (event) => {
      if (event.pointerId !== pointerId) return;
      consume(event);
      finish(false, true);
    },
    capture,
  );
  view.addEventListener(
    "lostpointercapture",
    (event) => {
      if (event.pointerId === pointerId) cancel();
    },
    capture,
  );
  view.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || event.repeat) return;
      consume(event);
      cancel();
    },
    capture,
  );
  view.addEventListener("wheel", consume, { ...capture, passive: false });
  view.addEventListener("blur", cancel, { signal: listeners.signal });
  view.addEventListener("resize", cancel, capture);
  doc.addEventListener("visibilitychange", cancel, capture);
  return cancel;
}
