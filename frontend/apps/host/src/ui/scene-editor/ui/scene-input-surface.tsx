"use client";

import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useRef, type ReactNode } from "react";

export function SceneInputSurface({ children }: { children: ReactNode }) {
  const touchViewport = useMobileScene();
  const canvasTouch = useRef(false);

  return (
    <div
      className={
        touchViewport ? "touch-scene-surface h-full w-full" : "h-full w-full"
      }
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
