"use client";

import { type MobilePointSelection } from "@camera-path/scene-runtime/viewport/mobile-point-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useThree } from "@react-three/fiber";
import { useEffect, useEffectEvent, useRef } from "react";
import type { Object3D } from "three";
import { createPointLongPress } from "./create-point-long-press";

export function useMobilePointGesture(
  enabled: boolean,
  select: (value: MobilePointSelection) => void,
) {
  const canvas = useThree((state) => state.gl.domElement);
  const gesture = useRef<ReturnType<typeof createPointLongPress> | null>(null);
  const onHold = useEffectEvent(select);

  useEffect(() => {
    if (!enabled) return;
    const hold = createPointLongPress((point) => onHold(point));
    gesture.current = hold;
    const window = canvas.ownerDocument.defaultView!;
    const down = (event: PointerEvent) =>
      hold.down(event, event.target === canvas);
    const preventMenu = (event: MouseEvent) => event.preventDefault();
    canvas.classList.add("mobile-point-gesture");
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", hold.move, true);
    window.addEventListener("pointerup", hold.end, true);
    window.addEventListener("pointercancel", hold.end, true);
    window.addEventListener("lostpointercapture", hold.end, true);
    window.addEventListener("blur", hold.reset);
    canvas.addEventListener("contextmenu", preventMenu);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", hold.move, true);
      window.removeEventListener("pointerup", hold.end, true);
      window.removeEventListener("pointercancel", hold.end, true);
      window.removeEventListener("lostpointercapture", hold.end, true);
      window.removeEventListener("blur", hold.reset);
      canvas.removeEventListener("contextmenu", preventMenu);
      canvas.classList.remove("mobile-point-gesture");
      hold.reset();
      gesture.current = null;
    };
  }, [canvas, enabled]);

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
