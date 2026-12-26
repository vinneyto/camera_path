import type {
  getAgentProviderSettings,
  testAgentProviderConnection,
  updateAgentProviderSettings,
} from "../client/generated/client";

export {
  getAgentProviderSettings,
  testAgentProviderConnection,
  updateAgentProviderSettings,
} from "../client/generated/client";

export type AgentProviderSettings = Extract<
  Awaited<ReturnType<typeof getAgentProviderSettings>>,
  { status: 200 }
>["data"];
export type AgentProviderUpdate = Parameters<
  typeof updateAgentProviderSettings
>[0];
export type AgentProviderTest = Parameters<
  typeof testAgentProviderConnection
>[0];
export type AgentProviderTestStatus = Extract<
  Awaited<ReturnType<typeof testAgentProviderConnection>>,
  { status: 200 }
>["data"]["status"];
