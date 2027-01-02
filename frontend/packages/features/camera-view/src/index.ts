import type { FeatureSlots } from "@camera-path/slots";
import { CameraViewScene } from "./scene/scene";
import { DesktopCommentReframeSettings } from "./ui/desktop-comment-reframe-settings";
import { TouchCameraScrollSettings } from "./ui/touch-camera-scroll-settings";
import { WheelCameraScrollSettings } from "./ui/wheel-camera-scroll-settings";
import { CameraViewToolbar } from "./ui/toolbar";

export const slots = {
  settings: {
    editor: [
      DesktopCommentReframeSettings,
      TouchCameraScrollSettings,
      WheelCameraScrollSettings,
    ],
  },
  project: {
    scene: [CameraViewScene],
    toolbar: [CameraViewToolbar],
  },
} as const satisfies FeatureSlots;
