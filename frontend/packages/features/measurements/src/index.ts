import type { FeatureSlots } from "@camera-path/slots";
import { AreaMeasurementsScene } from "./scene/area-measurements-scene";
import { DistanceMeasurementsScene } from "./scene/distance-measurements-scene";

export const slots = {
  project: { scene: [DistanceMeasurementsScene, AreaMeasurementsScene] },
} as const satisfies FeatureSlots;
