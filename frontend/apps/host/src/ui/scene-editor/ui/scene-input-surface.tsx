"use client";

import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useRef, type ReactNode } from "react";

export function SceneInputSurface({
  children,
  recording,
  panY = false,
}: {
  children: ReactNode;
  recording?: boolean;
  panY?: boolean;
}) {
  const touchViewport = useMobileScene();
  const canvasTouch = useRef(false);

  return (
    <div
      data-scene-input-surface
      data-project-recording={recording || undefined}
      // Some renderer controls reset the canvas's inline touchAction to auto.
      className={`h-full w-full ${panY ? "touch-pan-y [&_canvas]:touch-pan-y!" : "touch-none [&_canvas]:touch-none!"} group-has-[[data-scene-annotation]]/viewport:invisible${touchViewport ? " touch-scene-surface" : ""}`}
      onPointerDownCapture={(event) => {
        canvasTouch.current =
          event.target instanceof HTMLCanvasElement &&
          event.pointerType === "touch";
      }}
      onContextMenuCapture={(event) => {
        if (
          touchViewport &&
          canvasTouch.current &&
          event.target instanceof HTMLCanvasElement
        )
          event.preventDefault();
      }}
    >
      {children}
    </div>
  );
}
