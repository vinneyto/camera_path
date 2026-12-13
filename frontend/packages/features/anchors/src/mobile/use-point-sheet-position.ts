"use client";

import { useLayoutEffect, type RefObject } from "react";
import type { PointFrame } from "@camera-path/scene-runtime/viewport/viewport-provider";

export function usePointSheetPosition(
  ref: RefObject<HTMLElement | null>,
  position: PointFrame["position"] | undefined,
  markerHalfHeight: number,
  onFrameChange?: (frame: PointFrame | null) => void,
) {
  useLayoutEffect(() => {
    const sheet = ref.current;
    const viewport = window.visualViewport;
    if (!sheet) return;
    let previous: PointFrame | undefined;

    const measure = () => {
      // The fixed sheet uses layout-viewport coordinates, but must stop at
      // the visible bottom edge when the software keyboard or zoom pans it.
      const top = viewport?.offsetTop ?? 0;
      const layoutHeight = document.documentElement.clientHeight;
      const visibleBottom = top + (viewport?.height ?? layoutHeight);
      const dockBottom = Math.min(layoutHeight, visibleBottom);
      if (viewport) {
        sheet.style.bottom = `${layoutHeight - dockBottom}px`;
        sheet.style.left = `${viewport.offsetLeft}px`;
        sheet.style.width = `${viewport.width}px`;
        sheet.style.maxHeight = `${viewport.height}px`;
      }
      if (position && onFrameChange) {
        // Use the docked edge, not the sheet's transient entrance transform.
        const bottom = dockBottom - sheet.offsetHeight;
        if (previous?.top !== top || previous.bottom !== bottom) {
          previous = { position, top, bottom, markerHalfHeight };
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
  }, [ref, position, markerHalfHeight, onFrameChange]);
}
