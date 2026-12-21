import type { CapturedMarkerOverlay } from "./viewport-frame-capture";

/** Copy only the marker HTML which was visible at the captured frame. */
export function captureSceneMarkerOverlays(
  canvas: HTMLCanvasElement,
): CapturedMarkerOverlay[] {
  const scope = canvas.closest("[data-scene-input-surface]");
  const view = canvas.ownerDocument.defaultView;
  const bounds = canvas.getBoundingClientRect();
  if (!scope || !view || bounds.width <= 0 || bounds.height <= 0) return [];
  const desktopLayer = scope.parentElement?.querySelector(
    ":scope > [data-desktop-marker-layer]",
  );

  const entries: { overlay: CapturedMarkerOverlay; order: number }[] = [];
  const markers = [
    ...scope.querySelectorAll<HTMLElement>("[data-scene-marker]"),
    ...(desktopLayer?.querySelectorAll<HTMLElement>("[data-scene-marker]") ??
      []),
  ];
  for (const marker of markers) {
    if (
      marker.getClientRects().length === 0 ||
      view.getComputedStyle(marker).visibility !== "visible" ||
      marker.checkVisibility?.({
        opacityProperty: true,
        visibilityProperty: true,
      }) === false
    )
      continue;
    // Anchors have a zero-size projected origin with absolutely positioned
    // glyphs and labels. Test the actual visible extents, not just that origin.
    const intersects = [marker, ...marker.querySelectorAll("svg, span")].some(
      (node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left < bounds.right &&
          rect.right > bounds.left &&
          rect.top < bounds.bottom &&
          rect.bottom > bounds.top
        );
      },
    );
    if (!intersects) continue;
    const rect = marker.getBoundingClientRect();

    // Clone visuals, not event handlers. A comment's button provides group
    // and aria-expanded styles; use a passive div to preserve those styles.
    let element = marker.cloneNode(true) as HTMLElement;
    if (marker.tagName === "BUTTON") {
      const passive = canvas.ownerDocument.createElement("div");
      passive.className = element.className;
      passive.style.cssText = element.style.cssText;
      const selected = element.getAttribute("aria-expanded");
      if (selected !== null) passive.setAttribute("aria-expanded", selected);
      passive.append(...element.childNodes);
      element = passive;
    }
    element.querySelectorAll("button").forEach((button) => button.remove());
    for (const node of [
      element,
      ...element.querySelectorAll<HTMLElement>("[id], [tabindex], [title]"),
    ]) {
      node.removeAttribute("id");
      node.removeAttribute("tabindex");
      node.removeAttribute("title");
    }
    element.removeAttribute("data-scene-marker");
    // Match Drei's depth-dependent stacking order inside the overlay.
    let order = 0;
    for (
      let ancestor = marker.parentElement;
      ancestor && ancestor !== scope && ancestor !== desktopLayer;
      ancestor = ancestor.parentElement
    ) {
      const z = Number.parseInt(view.getComputedStyle(ancestor).zIndex, 10);
      if (Number.isFinite(z)) {
        order = z;
        break;
      }
    }
    entries.push({
      order,
      overlay: {
        x: (rect.left + rect.width / 2 - bounds.left) / bounds.width,
        y: (rect.top + rect.height / 2 - bounds.top) / bounds.height,
        element,
      },
    });
  }
  return entries
    .sort((a, b) => a.order - b.order)
    .map(({ overlay }) => overlay);
}
