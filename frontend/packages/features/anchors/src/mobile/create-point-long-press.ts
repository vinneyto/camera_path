import { MOBILE_LONG_PRESS_MS } from "@camera-path/scene-runtime/interaction/constants";
import type { MobilePointSelection } from "@camera-path/types/editor-state";

type SurfaceSelection = Extract<MobilePointSelection, { kind: "surface" }>;
type Pointer = Pick<
  PointerEvent,
  | "pointerId"
  | "pointerType"
  | "isPrimary"
  | "clientX"
  | "clientY"
  | "timeStamp"
>;
const MOVE_PX = 8;

export function createPointLongPress(
  onHold: (value: SurfaceSelection) => void,
  beforePick?: () => void,
) {
  const pointers = new Set<number>();
  let candidate: { origin: Pointer; selection: SurfaceSelection } | null = null;

  function cancel() {
    candidate = null;
  }

  function move(event: Pointer) {
    const origin = candidate?.origin;
    if (
      origin?.pointerId === event.pointerId &&
      Math.hypot(
        event.clientX - origin.clientX,
        event.clientY - origin.clientY,
      ) > MOVE_PX
    )
      cancel();
  }

  function end(event: Pointer) {
    if (pointers.delete(event.pointerId)) cancel();
  }

  return {
    down(event: Pointer, onScene: boolean) {
      if (event.pointerType !== "touch") return;
      if (onScene || pointers.size > 0) pointers.add(event.pointerId);
      if (pointers.size !== 1) cancel();
      else if (onScene && event.isPrimary) beforePick?.();
    },
    hit(event: Pointer, selection: SurfaceSelection) {
      if (
        candidate ||
        event.pointerType !== "touch" ||
        !event.isPrimary ||
        pointers.size !== 1 ||
        !pointers.has(event.pointerId)
      )
        return;
      candidate = { origin: event, selection };
    },
    move,
    release(event: Pointer) {
      move(event);
      const held =
        candidate?.origin.pointerId === event.pointerId &&
        event.timeStamp - candidate.origin.timeStamp >= MOBILE_LONG_PRESS_MS
          ? candidate.selection
          : null;
      end(event);
      if (held) onHold(held);
    },
    end,
    cancel,
    reset() {
      cancel();
      pointers.clear();
    },
  };
}
