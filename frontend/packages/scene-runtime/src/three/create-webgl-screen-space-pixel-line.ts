import { Line2 } from "three/addons/lines/Line2.js";
import type { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";

import type { ScreenSpacePixelLineOptions } from "./create-screen-space-pixel-line";

export function createWebGlScreenSpacePixelLine(
  geometry: LineGeometry,
  options: ScreenSpacePixelLineOptions,
) {
  // Line2.onBeforeRender takes the current viewport in CSS pixels from WebGL.
  return new Line2(
    geometry,
    new LineMaterial({ ...options, toneMapped: false, worldUnits: false }),
  );
}
