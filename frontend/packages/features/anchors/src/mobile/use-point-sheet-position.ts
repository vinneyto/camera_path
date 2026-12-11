"use client";

import { useLayoutEffect, type RefObject } from "react";

export function usePointSheetPosition(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const sheet = ref.current;
    const viewport = window.visualViewport;
    if (!sheet || !viewport) return;

    const measure = () => {
      // The fixed sheet uses layout-viewport coordinates, but must stop at
      // the visible bottom edge when the software keyboard or zoom pans it.
      const bottom = Math.max(
        0,
        document.documentElement.clientHeight -
          (viewport.offsetTop + viewport.height),
      );
      sheet.style.bottom = `${bottom}px`;
      sheet.style.left = `${viewport.offsetLeft}px`;
      sheet.style.width = `${viewport.width}px`;
      sheet.style.maxHeight = `${viewport.height}px`;
    };

    viewport.addEventListener("resize", measure);
    viewport.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      viewport.removeEventListener("resize", measure);
      viewport.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [ref]);
}
