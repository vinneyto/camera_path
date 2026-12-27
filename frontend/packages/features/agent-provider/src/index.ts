import type { FeatureSlots } from "@camera-path/slots";
import { AgentProviderSettings } from "./ui/agent-provider-settings";

export const slots = {
  settings: { agentProvider: [AgentProviderSettings] },
} as const satisfies FeatureSlots;
