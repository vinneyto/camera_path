import type { FeatureSlots } from "@camera-path/slots";
import { ObjectEffectControls } from "./ui/object-effect-controls";
import { PlaybackControls } from "./ui/controls";
import { PlaybackLoop } from "./ui/playback-loop";

export const slots = {
  project: {
    root: [PlaybackLoop],
  },
  timeline: {
    controls: [PlaybackControls, ObjectEffectControls],
  },
} as const satisfies FeatureSlots;
