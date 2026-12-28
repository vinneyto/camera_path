import type { ViewportVignette } from "./api";

// Also used when reviewing a reset and when an older API omits appearance.
export const DEFAULT_VIEWPORT_VIGNETTE = {
  enabled: false,
  size: 0.38,
  intensity: 0.22,
  softness: 1,
  tint: "#3b2e25",
} as const satisfies Required<ViewportVignette>;
