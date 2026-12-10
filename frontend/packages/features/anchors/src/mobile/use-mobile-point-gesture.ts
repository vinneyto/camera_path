"use client";

import { type MobilePointSelection } from "@camera-path/types/editor-state";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useThree } from "@react-three/fiber";
import { useEffect, useEffectEvent, useRef } from "react";
import { flushSync } from "react-dom";
import type { Object3D } from "three";
import { createPointLongPress } from "./create-point-long-press";

export function useMobilePointGesture(
  enabled: boolean,
  select: (value: MobilePointSelection) => void,
) {
  const canvas = useThree((state) => state.gl.domElement);
  const { events } = useViewportServices();
  const gesture = useRef<ReturnType<typeof createPointLongPress> | null>(null);
  const commitHold = useEffectEvent((point: MobilePointSelection) => {
    // Focus the composer within the touch release so iOS can open the keyboard.
    flushSync(() => select(point));
  });

  useEffect(() => {
    if (!enabled) return;
    const hold = createPointLongPress(
      (point) => onHold(point),
      // Window capture runs before the scene raycast. A synchronous change from
      // flushing damping happens before the current hit can arm the hold.
      () => events.emit("stopOrbitInertia", undefined),
    );
    gesture.current = hold;
    const window = canvas.ownerDocument.defaultView!;
    let released: MobilePointSelection | null = null;
    function onHold(point: MobilePointSelection) {
      released = point;
    }
    const down = (event: PointerEvent) => {
      released = null;
      hold.down(event, event.target === canvas);
    };
    const touchEnd = (event: TouchEvent) => {
      if (!released) return;
      const point = released;
      released = null;
      // Handle the touch here before compatibility mouse events can steal focus.
      event.preventDefault();
      commitHold(point);
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", hold.move, true);
    window.addEventListener("pointerup", hold.release, true);
    window.addEventListener("touchend", touchEnd, {
      capture: true,
      passive: false,
    });
    window.addEventListener("pointercancel", hold.end, true);
    window.addEventListener("lostpointercapture", hold.end, true);
    window.addEventListener("blur", hold.reset);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", hold.move, true);
      window.removeEventListener("pointerup", hold.release, true);
      window.removeEventListener("touchend", touchEnd, true);
      window.removeEventListener("pointercancel", hold.end, true);
      window.removeEventListener("lostpointercapture", hold.end, true);
      window.removeEventListener("blur", hold.reset);
      hold.reset();
      gesture.current = null;
    };
  }, [canvas, enabled, events]);

  useSceneEvent("surfacePointerDown", ({ hit, event }) => {
    for (
      let object: Object3D | null = event.object;
      object;
      object = object.parent
    ) {
      const id = object.userData.sceneObjectID;
      if (typeof id === "string") {
        gesture.current?.hit(event.nativeEvent, {
          kind: "surface",
          modelId: id,
          hit,
        });
        return;
      }
    }
  });
  useSceneEvent("controlsChange", () => gesture.current?.cancel());
}
