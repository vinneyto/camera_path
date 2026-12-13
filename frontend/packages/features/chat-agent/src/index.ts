import type { FeatureSlots } from "@camera-path/slots";
import { ChatSidebar } from "./ui/sidebar";
import { DesktopChatToggle } from "./ui/desktop-chat-toggle";

import { ChatJobsEffect } from "./effects/chat-jobs-effect";
import { GenerationPlacementEffect } from "./effects/generation-placement-effect";

export const slots = {
  project: {
    root: [GenerationPlacementEffect, ChatJobsEffect],
    headerStatus: [DesktopChatToggle],
    sidebar: [ChatSidebar],
  },
} as const satisfies FeatureSlots;
