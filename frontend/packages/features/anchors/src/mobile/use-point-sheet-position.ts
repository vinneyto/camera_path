"use client";

import { useLayoutEffect, type RefObject } from "react";
import type { PointFrame } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { getPointSheetViewport } from "./get-point-sheet-viewport";

export function usePointSheetPosition(
  ref: RefObject<HTMLElement | null>,
  position: PointFrame["position"] | undefined,
  markerHalfHeight: number,
  onFrameChange?: (frame: PointFrame | null) => void,
  comparison?: PointFrame["comparison"],
) {
  useLayoutEffect(() => {
    const sheet = ref.current;
    const viewport = window.visualViewport;
    if (!sheet) return;
    let previous: PointFrame | undefined;

    const measure = () => {
      // The fixed sheet uses layout-viewport coordinates, but must stop at
      // the visible bottom edge when the software keyboard or zoom pans it.
      const { left, top, width, height, dockBottom } = getPointSheetViewport();
      if (viewport) {
        sheet.style.bottom = `${document.documentElement.clientHeight - dockBottom}px`;
        sheet.style.left = `${left}px`;
        sheet.style.width = `${width}px`;
      }
      // The comparison is outside the sheet. Leave room for it even when
      // history fills the sheet or the visible viewport shrinks.
      sheet.style.maxHeight = `${Math.max(0, height - (comparison ? 64 : 0))}px`;
      if (position && onFrameChange) {
        // Use the docked edge, not the sheet's transient entrance transform.
        const bottom = dockBottom - sheet.offsetHeight;
        if (previous?.top !== top || previous.bottom !== bottom) {
          previous = {
            position,
            top,
            bottom,
            markerHalfHeight,
            ...(comparison && { comparison }),
          };
          onFrameChange(previous);
        }
      }
    };

    const observer = new ResizeObserver(measure);
    observer.observe(sheet);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      if (previous) onFrameChange?.(null);
    };
  }, [ref, position, markerHalfHeight, onFrameChange, comparison]);
}
