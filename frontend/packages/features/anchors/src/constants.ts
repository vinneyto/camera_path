import type { Vec3 } from "@camera-path/types/project";

export const ANCHOR_TRANSFORM_PRECISION = 4;
export const ANCHOR_MARKER_HIT_RADIUS = 0.13;
export const ANCHOR_MARKER_HIT_POSITION: Vec3 = [0, 0.1, 0];
export const ANCHOR_MARKER_HIT_SEGMENTS = 12;
export const ANCHOR_ICON_STROKE_WIDTH = 2;
export const ANCHOR_HEIGHT_DRAG_THRESHOLD_PX = 4;
export const ANCHOR_SELECTION_RADIUS = 0.08;
export const ANCHOR_SELECTION_MIN_HEIGHT = 0.08;
export const ANCHOR_SELECTION_COLLAPSED_RADIUS = 0.18;
export const ANCHOR_SELECTION_SEGMENTS = 12;
export const ANCHOR_SELECTION_MIDPOINT = 0.5;

// Drei's centered HTML markers are fixed-size in CSS pixels. Measure the
// visible glyph, not the saved comment button's larger touch target.
export const MOBILE_POINT_MARKER_SIZE = { comment: 28, surface: 32 } as const;
// MapPin has a 24-unit viewBox, an 8-unit rounded-body radius and a
// 2-unit stroke. Scale its painted diameter (18 units), not the SVG box.
export const ANCHOR_ICON_SIZE = (MOBILE_POINT_MARKER_SIZE.comment * 24) / 18;
export const ANCHOR_LABEL_BOTTOM = Math.ceil(ANCHOR_ICON_SIZE);
export const ANCHOR_GENERATION_BOTTOM = ANCHOR_LABEL_BOTTOM + 16;
// Persisted, selected pins have a 2px outer outline (outline-2 on the glyph).
// Use painted bounds for camera/sheet overlap; the button stays 44px wide.
export const MOBILE_POINT_MARKER_SELECTED_HALF_EXTENT = {
  comment: MOBILE_POINT_MARKER_SIZE.comment / 2 + 2,
  surface: MOBILE_POINT_MARKER_SIZE.surface / 2,
} as const;

export const ANCHOR_GENERATION_INDICATOR_CLASS =
  "absolute left-0 flex size-4 -translate-x-1/2 items-center justify-center rounded-full border border-orange-400/60 bg-background/90 text-orange-400 shadow-sm";
export const ANCHOR_GENERATION_SPINNER_CLASS =
  "size-3 animate-spin motion-reduce:animate-none";

export const ANCHOR_ICON_COLOR_CLASS = {
  normal: "fill-[var(--app-accent)] text-[color:var(--app-accent)]",
  highlighted: "fill-[var(--app-accent)] text-foreground",
} as const;

export const ANCHOR_LABEL_BORDER_CLASS = {
  normal: "border-orange-400/40",
  highlighted: "border-orange-300/70",
} as const;
