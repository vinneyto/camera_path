import type { FeatureSlots } from "@camera-path/slots";
import { DesktopCommentOverlay } from "./desktop/desktop-comment-overlay";

import { MobilePointOverlay } from "./mobile/mobile-point-overlay";

import { AnchorsScene } from "./scene/scene";
import { AnchorHint } from "./ui/hint";
import { AnchorStatus } from "./ui/status";

export const slots = {
  project: {
    scene: [AnchorsScene],
    sceneOverlay: [MobilePointOverlay, DesktopCommentOverlay],
    hints: [AnchorHint],
    headerStatus: [AnchorStatus],
  },
} as const satisfies FeatureSlots;
