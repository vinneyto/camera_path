import type { FeatureSlots } from "@camera-path/slots";
import { AccentColorSettings } from "./ui/accent-color-settings";
import { ThemeToggle } from "./ui/theme-toggle";

export const slots = {
  settings: { appearance: [AccentColorSettings] },
  navigation: {
    controls: [ThemeToggle],
  },
} as const satisfies FeatureSlots;
