"use client";

import { useLayoutEffect, type RefObject } from "react";

export function usePointSheetPosition(
  ref: RefObject<HTMLElement | null>,
  report: (top: number | null) => void,
) {
  useLayoutEffect(() => {
    const sheet = ref.current;
    if (!sheet) return;
    const viewport = window.visualViewport;
    function measure() {
      if (!sheet) return;
      const layoutHeight = document.documentElement.clientHeight;
      const visibleHeight = viewport?.height ?? layoutHeight;
      const bottom = (viewport?.offsetTop ?? 0) + visibleHeight;
      sheet.style.bottom = `${Math.max(0, layoutHeight - bottom)}px`;
      sheet.style.maxHeight = `${visibleHeight * 0.58}px`;
      report(bottom - sheet.offsetHeight);
    }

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
      report(null);
    };
  }, [ref, report]);
}
