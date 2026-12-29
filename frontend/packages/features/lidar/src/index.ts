import type { FeatureSlots } from "@camera-path/slots";

import { LidarTimeline } from "./timeline/timeline";
import { LidarScene } from "./ui/scene";

export const slots = {
  project: {
    scene: [LidarScene],
  },
  timeline: {
    tracks: [LidarTimeline],
  },
} as const satisfies FeatureSlots;
