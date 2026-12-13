import { useLayoutEffect, type RefObject } from "react";

export function useCommandPaletteViewport(
  enabled: boolean,
  rootRef: RefObject<HTMLDivElement | null>,
  listRef: RefObject<HTMLDivElement | null>,
) {
  useLayoutEffect(() => {
    const root = rootRef.current;
    const list = listRef.current;
    const viewport = window.visualViewport;
    if (!enabled || !root || !list || !viewport) return;

    let offset = 0;
    const update = () => {
      const gap = 8;
      const top = root.getBoundingClientRect().top - offset;
      const listStart = list.getBoundingClientRect().top - offset;
      const bottom = viewport.offsetTop + viewport.height - gap;
      // Keep the field and the start of the list visible in a short or panned viewport.
      offset = Math.max(
        viewport.offsetTop + gap - top,
        Math.min(0, bottom - listStart - 64),
      );
      root.style.setProperty("--command-palette-offset", `${offset}px`);
      root.style.setProperty(
        "--command-palette-list-height",
        `${Math.max(0, bottom - listStart - offset)}px`,
      );
    };

    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      root.style.removeProperty("--command-palette-offset");
      root.style.removeProperty("--command-palette-list-height");
    };
  }, [enabled, listRef, rootRef]);
}
