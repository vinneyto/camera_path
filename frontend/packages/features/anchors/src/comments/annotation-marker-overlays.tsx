"use client";

import type { CapturedMarkerOverlay } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { useLayoutEffect, useRef } from "react";

/** A separate transparent HTML layer aligned with the frozen annotation frame. */
export function AnnotationMarkerOverlays({
  overlays,
}: {
  overlays?: readonly CapturedMarkerOverlay[];
}) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const layer = host.current;
    if (!layer) return;
    for (const { x, y, element } of overlays ?? []) {
      const position = layer.ownerDocument.createElement("div");
      position.style.cssText = `position:absolute;left:${x * 100}%;top:${y * 100}%;transform:translate(-50%,-50%);pointer-events:none;`;
      position.appendChild(element.cloneNode(true));
      layer.appendChild(position);
    }
    return () => layer.replaceChildren();
  }, [overlays]);
  return (
    <div
      ref={host}
      data-annotation-markers
      aria-hidden="true"
      inert
      className="pointer-events-none absolute inset-0 overflow-hidden opacity-50 [&_*]:pointer-events-none!"
    />
  );
}
