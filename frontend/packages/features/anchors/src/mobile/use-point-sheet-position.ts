"use client";

import { useLayoutEffect, type RefObject } from "react";

export function usePointSheetPosition(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const sheet = ref.current;
    const scene = sheet?.offsetParent;
    if (!sheet || !scene) return;
    const viewport = window.visualViewport;

    function measure() {
      if (!sheet || !scene) return;
      const bounds = scene.getBoundingClientRect();
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportHeight =
        viewport?.height ?? document.documentElement.clientHeight;
      const top = Math.max(bounds.top, viewportTop);
      const bottom = Math.max(
        bounds.top,
        Math.min(bounds.bottom, viewportTop + viewportHeight),
      );

      sheet.style.bottom = `${bounds.bottom - bottom}px`;
      sheet.style.height = `${Math.max(0, Math.min(viewportHeight * 0.7, bottom - top))}px`;
    }

    const observer = new ResizeObserver(measure);
    observer.observe(scene);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [ref]);
}
