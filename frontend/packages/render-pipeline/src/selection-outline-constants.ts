// Auxiliary raster pass only: no viewport or picking camera enables this layer.
export const SELECTION_OUTLINE_MASK_LAYER = 9;
export const SELECTION_OUTLINE_OCCLUDER_LAYER = 10;
export const SELECTION_OUTLINE_CSS_RADIUS = 2;

// Sample an integer-texel disk, not a rescaled sparse kernel: the latter skips
// thin selected geometry on high-DPR canvases. Both shaders consume the same
// groups, activating offsets only when their physical distance is within 2 CSS
// pixels. The viewport caps the drawing-buffer DPR at 2.
type Tap = readonly [number, number];
const byDistance = new Map<number, Tap[]>();
const maxRadius = SELECTION_OUTLINE_CSS_RADIUS * 2;
for (let y = -maxRadius; y <= maxRadius; y++) {
  for (let x = -maxRadius; x <= maxRadius; x++) {
    const distanceSquared = x * x + y * y;
    if (distanceSquared === 0 || distanceSquared > maxRadius * maxRadius)
      continue;
    const minDpr = Math.sqrt(distanceSquared) / SELECTION_OUTLINE_CSS_RADIUS;
    const group = byDistance.get(minDpr) ?? [];
    group.push([x, y]);
    byDistance.set(minDpr, group);
  }
}
export const SELECTION_OUTLINE_TAP_GROUPS = [...byDistance.entries()].sort(
  ([a], [b]) => a - b,
);
