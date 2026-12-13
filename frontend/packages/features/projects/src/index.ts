import type { FeatureSlots } from "@camera-path/slots";
import { ProjectSettings } from "./ui/project-settings";
import { ProjectSettingsLink } from "./ui/project-settings-link";
import { ProjectsContent } from "./ui/content";

export const slots = {
  project: { headerStatus: [ProjectSettingsLink], settings: [ProjectSettings] },
  dashboard: {
    content: [ProjectsContent],
  },
} as const satisfies FeatureSlots;
