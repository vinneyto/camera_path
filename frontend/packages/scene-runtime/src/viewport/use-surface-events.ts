"use client";
import type { SceneSurfaceHit, SceneSurfaceProps } from "../surface";
import { useViewportServices } from "./viewport-provider";
export function useSurfaceEvents(): Pick<
  SceneSurfaceProps,
  | "onSurfacePointerDown"
  | "onSurfacePointerMove"
  | "onSurfacePointerUp"
  | "onPointerOut"
  | "onPointerCancel"
> {
  const { events, frameCapture } = useViewportServices();
  function withPlacementFrame(hit: SceneSurfaceHit) {
    const frame = frameCapture.readFrame();
    if (frame?.elapsedSeconds === undefined) return hit;
    return {
      ...hit,
      placementFrame: {
        elapsedSeconds: frame.elapsedSeconds,
        sceneView: frameCapture.readView(),
      },
    };
  }
  return {
    onSurfacePointerDown: (hit, event) =>
      events.emit("surfacePointerDown", {
        hit: withPlacementFrame(hit),
        event,
      }),
    onSurfacePointerMove: (hit, event) =>
      events.emit("surfacePointerMove", { hit, event }),
    onSurfacePointerUp: (hit, event) =>
      events.emit("surfacePointerUp", { hit: withPlacementFrame(hit), event }),
    onPointerOut: () => events.emit("surfacePointerOut", undefined),
    onPointerCancel: (event) => events.emit("surfacePointerCancel", event),
  };
}
