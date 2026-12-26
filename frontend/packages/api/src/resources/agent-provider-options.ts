import type {
  AgentProviderSettings,
  AgentProviderTestStatus,
} from "./agent-provider-api";

export const agentProviderModels = {
  "gpt-6.2-sol": "Sol (default)",
  "gpt-6.1-terra": "Terra",
  "gpt-6-luna": "Luna",
} as const satisfies Record<AgentProviderSettings["model"], string>;

export const agentProviderTestStatuses = {
  connected: "Connection successful. Nothing was saved.",
  missing_key: "Enter an API key or save one before testing.",
  connection_failed: "Could not connect to OpenAI.",
  runtime_unavailable: "The agent runtime is unavailable.",
} as const satisfies Record<AgentProviderTestStatus, string>;
