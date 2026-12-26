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
  connection_failed:
    "Could not connect to OpenAI. Check the API key and its access to the selected model, then try again.",
  runtime_unavailable:
    "The agent runtime is unavailable. Ask your deployment operator to check the Hermes runtime, then try again.",
} as const satisfies Record<AgentProviderTestStatus, string>;
