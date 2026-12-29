"use client";
import { useLayoutEffect, useState } from "react";

export function useElementHeight(active: boolean) {
  const [element, elementRef] = useState<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);

  useLayoutEffect(() => {
    if (!active || !element) return;

    const updateHeight = () =>
      setHeight(element.getBoundingClientRect().height);
    const observer = new ResizeObserver(updateHeight);
    updateHeight();
    observer.observe(element);
    return () => observer.disconnect();
  }, [active, element]);

  return { elementRef, height: active && element ? height : 0 };
}
