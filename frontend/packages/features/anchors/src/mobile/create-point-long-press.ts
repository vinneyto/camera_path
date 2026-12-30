import { MOBILE_LONG_PRESS_MS } from "@camera-path/scene-runtime/interaction/constants";
import type { MobilePointSelection } from "@camera-path/types/editor-state";

type SurfaceSelection = Extract<MobilePointSelection, { kind: "surface" }>;
type Pointer = Pick<
  PointerEvent,
  "pointerId" | "pointerType" | "isPrimary" | "clientX" | "clientY"
>;
const MOVE_PX = 8;

export function createPointLongPress(
  onHold: (value: SurfaceSelection) => void,
  beforePick?: () => void,
) {
  const pointers = new Set<number>();
  let origin: Pointer | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let recognized: { pointerId: number; selection: SurfaceSelection } | null =
    null;

  function cancel() {
    clearTimeout(timer);
    origin = null;
  }

  function move(event: Pointer) {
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
    if (recognized?.pointerId === event.pointerId) recognized = null;
  }

  return {
    down(event: Pointer, onScene: boolean) {
      if (event.pointerType !== "touch") return;
      if (onScene || pointers.size > 0) pointers.add(event.pointerId);
      if (pointers.size !== 1) cancel();
      else if (onScene && event.isPrimary) beforePick?.();
    },
    hit(
      event: Pointer,
      selection: SurfaceSelection,
      retainFrame?: () => void,
      isPlacementCurrent?: () => boolean,
    ) {
      if (
        origin ||
        recognized ||
        event.pointerType !== "touch" ||
        !event.isPrimary ||
        pointers.size !== 1 ||
        !pointers.has(event.pointerId)
      )
        return;
      origin = event;
      retainFrame?.();
      timer = setTimeout(() => {
        origin = null;
        // A draft's write contact can outlive the hit that may open it.
        if (isPlacementCurrent?.() === false) return;
        recognized = { pointerId: event.pointerId, selection };
        onHold(selection);
      }, MOBILE_LONG_PRESS_MS);
    },
    move,
    release(event: Pointer) {
      const selection =
        recognized?.pointerId === event.pointerId ? recognized.selection : null;
      end(event);
      return selection;
    },
    end,
    cancel,
    reset() {
      cancel();
      pointers.clear();
      recognized = null;
    },
  };
}
