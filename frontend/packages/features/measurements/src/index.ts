import type { FeatureSlots } from "@camera-path/slots";
import { DistanceMeasurementsScene } from "./scene/distance-measurements-scene";

export const slots = {
  project: { scene: [DistanceMeasurementsScene] },
} as const satisfies FeatureSlots;
