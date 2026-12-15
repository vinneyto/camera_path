const wrappers = new Map<Element, HTMLElement>();
let observer: IntersectionObserver | undefined;

export function observeAnchorMarkerTransform(
  content: HTMLDivElement | null,
): (() => void) | undefined {
  const wrapper = content?.parentElement;
  if (!content || !wrapper || typeof IntersectionObserver === "undefined")
    return;

  // The Html ref lands inside Drei's translated wrapper. Observe the projected
  // point, which stays mounted even when the drag preview swaps the glyph.
  const current = (observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const wrapper = wrappers.get(target);
      if (wrapper) wrapper.style.willChange = isIntersecting ? "transform" : "";
    }
  }));
  wrappers.set(content, wrapper);
  current.observe(content);

  return () => {
    current.unobserve(content);
    wrappers.delete(content);
    wrapper.style.removeProperty("will-change");
    if (wrappers.size === 0) {
      current.disconnect();
      observer = undefined;
    }
  };
}
