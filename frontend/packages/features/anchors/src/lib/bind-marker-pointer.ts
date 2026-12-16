import type { createMarkerDrag, MarkerDragSample } from "./create-marker-drag";

export function bindMarkerPointer(
  target: HTMLElement,
  pointerId: number,
  drag: NonNullable<ReturnType<typeof createMarkerDrag>>,
  preview: (sample: MarkerDragSample | null) => void,
  end: (suppressClick: boolean, commit: MarkerDragSample | null) => void,
) {
  const doc = target.ownerDocument;
  const view = doc.defaultView!;
  let done = false;
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };

  function finish(suppressClick: boolean, commit: MarkerDragSample | null) {
    if (done) return;
    done = true;
    listeners.abort();
    if (target.hasPointerCapture(pointerId))
      target.releasePointerCapture(pointerId);
    end(suppressClick, commit);
  }
  function cancel() {
    finish(true, null);
  }
  function sample(event: PointerEvent) {
    return drag.sample({ x: event.clientX, y: event.clientY });
  }

  view.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerId === pointerId) preview(sample(event));
    },
    capture,
  );
  view.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== pointerId) return;
      if (!target.isConnected) {
        cancel();
        return;
      }
      const release = sample(event);
      finish(drag.moved, release?.commit ? release : null);
    },
    capture,
  );
  view.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerId !== pointerId) cancel();
    },
    capture,
  );
  for (const type of ["pointercancel", "lostpointercapture"] as const)
    view.addEventListener(
      type,
      (event) => {
        if (event.pointerId === pointerId) cancel();
      },
      capture,
    );
  view.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    },
    capture,
  );
  // A normal click transfers focus from the composer (or canvas) to the
  // marker after pointerdown. Capturing descendant blur cancels that very
  // gesture, suppressing the first click. Only actual window blur cancels it.
  view.addEventListener("blur", cancel, { signal: listeners.signal });
  view.addEventListener("resize", cancel, capture);
  doc.addEventListener("visibilitychange", cancel, capture);
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // The pointer is already gone; don't arm listeners for a later pointerup.
    cancel();
  }
  return cancel;
}
