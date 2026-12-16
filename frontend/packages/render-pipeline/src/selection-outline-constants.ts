// Auxiliary raster pass only: no viewport or picking camera enables this layer.
export const SELECTION_OUTLINE_MASK_LAYER = 9;
export const SELECTION_OUTLINE_OCCLUDER_LAYER = 10;
export const SELECTION_OUTLINE_CSS_RADIUS = 2;

// Sample an integer-texel disk, not a rescaled sparse kernel: the latter skips
// thin selected geometry on high-DPR canvases. Both shaders consume the same
// groups. A tap at distance d covers clamp(radius + 1 - d, 0, 1) of
// the destination pixel: complete pixels inside the requested radius and a
// fractional pixel at the outside edge. In particular an axis-aligned edge
// has exactly radius device-pixels of integrated coverage at fractional DPR.
// The viewport caps the drawing-buffer DPR at 2; retain the AA fringe too.
export const SELECTION_OUTLINE_AA_FRINGE = 1;
type Tap = readonly [number, number];
const byDistance = new Map<number, Tap[]>();
const maxRadius = SELECTION_OUTLINE_CSS_RADIUS * 2;
for (let y = -maxRadius; y <= maxRadius; y++) {
  for (let x = -maxRadius; x <= maxRadius; x++) {
    const distanceSquared = x * x + y * y;
    const distance = Math.sqrt(distanceSquared);
    if (distance === 0 || distance >= maxRadius + SELECTION_OUTLINE_AA_FRINGE)
      continue;
    const group = byDistance.get(distance) ?? [];
    group.push([x, y]);
    byDistance.set(distance, group);
  }
}
export const SELECTION_OUTLINE_TAP_GROUPS = [...byDistance.entries()].sort(
  ([a], [b]) => a - b,
);
