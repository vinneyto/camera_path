import { raycastPlacementSurfaces } from "@camera-path/scene-runtime/picking/raycast-placement-surfaces";
import { canvasPointToClient } from "@camera-path/scene-runtime/interaction/canvas-point-to-client";
import type { CanvasCssPoint } from "@camera-path/scene-runtime/viewport/viewport-canvas-selection";
import { useThree } from "@react-three/fiber";
import { useEffect, useEffectEvent, useRef } from "react";
import { Raycaster, Vector2 } from "three";
import { readViewportPickPresentation } from "@camera-path/render-pipeline";
import type { useCloudPlacementInteraction } from "./use-cloud-placement-interaction";

export function useCloudPlacementRaycast(
  enabled: boolean,
  placement: ReturnType<typeof useCloudPlacementInteraction>,
) {
  const { gl, camera, scene } = useThree();
  const picker = useRef<{ raycaster: Raycaster; pointer: Vector2 } | null>(
    null,
  );
  const canvas = gl.domElement;
  function hit(
    event: { clientX: number; clientY: number },
    rect = canvas.getBoundingClientRect(),
  ) {
    if (rect.width === 0 || rect.height === 0) return null;
    if (!picker.current) {
      const raycaster = new Raycaster();
      raycaster.layers.enableAll();
      picker.current = { raycaster, pointer: new Vector2() };
    }
    const { raycaster, pointer } = picker.current;
    pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      (-(event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const pickCamera = readViewportPickPresentation(scene)?.camera ?? camera;
    pickCamera.updateWorldMatrix(true, false);
    raycaster.setFromCamera(pointer, pickCamera);
    raycaster.near = pickCamera.near;
    raycaster.far = pickCamera.far;
    return raycastPlacementSurfaces(scene, raycaster);
  }
  const raycast = useEffectEvent(hit);
  const pointerEvents = useEffectEvent(() => placement.pointerEvents);
  useEffect(() => {
    if (!enabled) return;
    const down = (event: PointerEvent) => {
      if (event.button !== 0) return;
      pointerEvents().onPointerDown(raycast(event), event);
      canvas.setPointerCapture?.(event.pointerId);
    };
    const move = (event: PointerEvent) =>
      pointerEvents().onPointerMove(raycast(event), event);
    const up = (event: PointerEvent) => {
      pointerEvents().onPointerUp(raycast(event), event);
      if (canvas.hasPointerCapture?.(event.pointerId))
        canvas.releasePointerCapture(event.pointerId);
    };
    const leave = () => pointerEvents().onPointerLeave();
    const cancel = () => pointerEvents().onPointerCancel();
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointerleave", leave);
    canvas.addEventListener("pointercancel", cancel);
    return () => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("pointercancel", cancel);
    };
  }, [enabled, canvas]);
  return (point: CanvasCssPoint) => {
    const client = canvasPointToClient(canvas, point);
    if (!client)
      throw new Error("The placement point must be on the uncovered canvas.");
    return hit(client, client.rect);
  };
}
