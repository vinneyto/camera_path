import type { FeatureSlots } from "@camera-path/slots";
import { ChatSidebar } from "./ui/sidebar";

import { ChatJobsEffect } from "./effects/chat-jobs-effect";
import { GenerationPlacementEffect } from "./effects/generation-placement-effect";

export const slots = {
  project: {
    root: [GenerationPlacementEffect, ChatJobsEffect],
    sidebar: [ChatSidebar],
  },
} as const satisfies FeatureSlots;
