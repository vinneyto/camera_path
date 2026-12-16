import type { FeatureSlots } from "@camera-path/slots";
import { CameraViewScene } from "./scene/scene";
import { DesktopCommentReframeSettings } from "./ui/desktop-comment-reframe-settings";
import { CameraViewToolbar } from "./ui/toolbar";

export const slots = {
  settings: { content: [DesktopCommentReframeSettings] },
  project: {
    scene: [CameraViewScene],
    toolbar: [CameraViewToolbar],
  },
} as const satisfies FeatureSlots;
