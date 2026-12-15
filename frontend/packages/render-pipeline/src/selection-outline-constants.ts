// Auxiliary raster pass only: no viewport or picking camera enables this layer.
export const SELECTION_OUTLINE_MASK_LAYER = 9;
export const SELECTION_OUTLINE_OCCLUDER_LAYER = 10;
export const SELECTION_OUTLINE_COLOR = 0x22b8ff;
// Device-pixel offsets. Always sample adjacent texels so subpixel geometry
// doesn't get a detached outline. The editor caps DPR at 2 in both viewports.
export const SELECTION_OUTLINE_NEAR_TAPS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
] as const;
export const SELECTION_OUTLINE_FAR_TAPS = [
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
] as const;
export const SELECTION_OUTLINE_HIGH_DPR = 1.5;
