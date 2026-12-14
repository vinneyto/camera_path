"use client";

import { useLayoutEffect, type RefObject } from "react";
import {
  useViewportServices,
  type DesktopCommentFrame,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { Vec3 } from "@camera-path/types/project";

export function useDesktopCommentPanelBounds(
  ref: RefObject<HTMLElement | null>,
  position: Vec3 | undefined,
  markerHalfExtent: number,
) {
  const { setDesktopCommentFrame } = useViewportServices();
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel || !position) return;
    const view = panel.ownerDocument.defaultView!;
    let previous: DesktopCommentFrame | undefined;
    function measure() {
      if (!panel || !position) return;
      const { left, right, top, bottom } = panel.getBoundingClientRect();
      if (
        previous?.left === left &&
        previous.right === right &&
        previous.top === top &&
        previous.bottom === bottom
      )
        return;
      previous = { position, left, right, top, bottom, markerHalfExtent };
      setDesktopCommentFrame(previous);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    if (panel.parentElement) observer.observe(panel.parentElement);
    view.addEventListener("resize", measure);
    view.addEventListener("scroll", measure, true);
    measure();
    return () => {
      observer.disconnect();
      view.removeEventListener("resize", measure);
      view.removeEventListener("scroll", measure, true);
      setDesktopCommentFrame(null);
    };
  }, [ref, position, markerHalfExtent, setDesktopCommentFrame]);
}
