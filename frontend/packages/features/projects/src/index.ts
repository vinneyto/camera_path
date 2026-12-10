import type { FeatureSlots } from "@camera-path/slots";
import { ProjectCoverControl } from "./ui/project-cover-control";
import { ProjectsContent } from "./ui/content";

export const slots = {
  project: { headerStatus: [ProjectCoverControl] },
  dashboard: {
    content: [ProjectsContent],
  },
} as const satisfies FeatureSlots;
