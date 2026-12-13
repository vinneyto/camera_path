import type { FeatureSlots } from "@camera-path/slots";
import { MobilePointOverlay } from "./mobile/mobile-point-overlay";
import { MobilePointsScene } from "./mobile/mobile-points-scene";
import { AnchorsScene } from "./scene/scene";
import { AnchorHint } from "./ui/hint";
import { AnchorStatus } from "./ui/status";

export const slots = {
  project: {
    scene: [AnchorsScene, MobilePointsScene],
    sceneOverlay: [MobilePointOverlay],
    hints: [AnchorHint],
    headerStatus: [AnchorStatus],
  },
} as const satisfies FeatureSlots;
