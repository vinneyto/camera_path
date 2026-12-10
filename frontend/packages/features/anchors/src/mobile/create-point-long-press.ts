import type { MobilePointSelection } from "@camera-path/types/editor-state";

type SurfaceSelection = Extract<MobilePointSelection, { kind: "surface" }>;
type Pointer = Pick<
  PointerEvent,
  "pointerId" | "pointerType" | "isPrimary" | "clientX" | "clientY"
>;
const HOLD_MS = 500;
const MOVE_PX = 8;

export function createPointLongPress(
  onHold: (value: SurfaceSelection) => void,
  beforePick?: () => void,
) {
  const pointers = new Set<number>();
  let origin: Pointer | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    origin = null;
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
        origin ||
        event.pointerType !== "touch" ||
        !event.isPrimary ||
        pointers.size !== 1 ||
        !pointers.has(event.pointerId)
      )
        return;
      origin = event;
      timer = setTimeout(() => {
        timer = undefined;
        onHold(selection);
      }, HOLD_MS);
    },
    move(event: Pointer) {
      if (
        origin?.pointerId === event.pointerId &&
        Math.hypot(
          event.clientX - origin.clientX,
          event.clientY - origin.clientY,
        ) > MOVE_PX
      )
        cancel();
    },
    end(event: Pointer) {
      const tracked = pointers.delete(event.pointerId);
      if (tracked) cancel();
    },
    cancel,
    reset() {
      cancel();
      pointers.clear();
    },
  };
}
