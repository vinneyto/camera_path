"use client";

import { useAuth, useConfirmedEditorSession } from "@camera-path/api";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { AGENT_PROVIDER_SESSION_HEADER } from "@camera-path/api/identity/agent-provider-session";
import {
  getAgentProviderSettings,
  testAgentProviderConnection,
  updateAgentProviderSettings,
  type AgentProviderSettings,
  type AgentProviderTest,
  type AgentProviderUpdate,
} from "@camera-path/api/resources/agent-provider-api";
import { agentProviderTestStatuses } from "@camera-path/api/resources/agent-provider-options";
import { useLayoutEffect, useRef, useState } from "react";

type Session = NonNullable<ReturnType<typeof useConfirmedEditorSession>>;
type Operation = "save" | "test" | "remove";
type Feedback = { message: string; error?: boolean };
type Ready = {
  kind: "ready";
  settings: AgentProviderSettings;
  pending?: Operation;
  feedback?: Feedback;
};
type State =
  Ready | { kind: "loading" | "unavailable" | "denied" | "loadFailed" };
type Scope = {
  session: Session;
  controller: AbortController;
  busy: boolean;
};
type Request =
  | { kind: "test"; body: AgentProviderTest }
  | { kind: "save" | "remove"; body: AgentProviderUpdate };

export function useAgentProviderSettings() {
  const session = useConfirmedEditorSession();
  const { editorSettingsAuth } = useAuth();
  const scopeRef = useRef<Scope | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    attempt: number;
    session: Session;
    state: State;
  }>();
  const state: State =
    result && result.session === session && result.attempt === attempt
      ? result.state
      : { kind: "loading" };

  function failure(error: unknown) {
    if (!(error instanceof ApiError)) return;
    if (error.status === 401 || error.status === 403) return "denied" as const;
    if (error.status === 503) return "unavailable" as const;
  }

  useLayoutEffect(() => {
    if (!session || editorSettingsAuth.read() !== session) return;
    const controller = new AbortController();
    const scope = { session, controller, busy: false };
    scopeRef.current = scope;
    // Retire immediately, even when React batches multiple auth changes.
    const unsubscribe = editorSettingsAuth.subscribe(() => controller.abort());
    const accept = (state: State) => {
      if (!controller.signal.aborted && editorSettingsAuth.read() === session)
        setResult({ attempt, session, state });
    };
    void getAgentProviderSettings({
      headers: { [AGENT_PROVIDER_SESSION_HEADER]: session.sessionId },
      signal: controller.signal,
    }).then(
      (response) => {
        if (response.status === 200) {
          accept({ kind: "ready", settings: response.data });
        } else {
          accept({
            kind:
              failure(agentProviderRequestError(response.status)) ??
              "loadFailed",
          });
        }
      },
      (error: unknown) => accept({ kind: failure(error) ?? "loadFailed" }),
    );
    return () => {
      scopeRef.current = null;
      unsubscribe();
      controller.abort();
    };
  }, [attempt, session, editorSettingsAuth]);

  function run(request: Request) {
    const scope = scopeRef.current;
    if (
      !scope ||
      scope.busy ||
      scope.controller.signal.aborted ||
      scope.session !== session ||
      editorSettingsAuth.read() !== session ||
      state.kind !== "ready"
    )
      return;

    const options = {
      headers: { [AGENT_PROVIDER_SESSION_HEADER]: scope.session.sessionId },
      signal: scope.controller.signal,
    };
    const settings = state.settings;
    const operation = request.kind;
    scope.busy = true;
    setResult({
      attempt,
      session,
      state: { kind: "ready", settings, pending: operation },
    });
    const accept = (next: State) => {
      scope.busy = false;
      if (
        scopeRef.current === scope &&
        !options.signal.aborted &&
        editorSettingsAuth.read() === session
      )
        setResult({ attempt, session, state: next });
    };

    // Deliberately use the plain generated functions. Mutation cache entries,
    // telemetry, and React state must never receive the candidate body.
    const pending: Promise<Ready> =
      request.kind === "test"
        ? testAgentProviderConnection(request.body, options).then(
            (response) => {
              if (response.status !== 200)
                throw agentProviderRequestError(response.status);
              const { data } = response;
              return {
                kind: "ready",
                settings,
                feedback: {
                  message: agentProviderTestStatuses[data.status],
                  error: data.status !== "connected",
                },
              };
            },
          )
        : updateAgentProviderSettings(request.body, options).then(
            (response) => {
              if (response.status !== 200)
                throw agentProviderRequestError(response.status);
              return {
                kind: "ready",
                settings: response.data,
                feedback: {
                  message:
                    operation === "remove"
                      ? "API key removed."
                      : "Settings saved.",
                },
              };
            },
          );
    void pending.then(accept, (error: unknown) => {
      const blocked = failure(error);
      accept(
        blocked
          ? { kind: blocked }
          : {
              kind: "ready",
              settings,
              feedback: {
                error: true,
                message:
                  operation === "test"
                    ? "Could not test the connection. Try again."
                    : operation === "remove"
                      ? "Could not remove the key. Reopen this section to check the saved settings."
                      : "Could not save settings. Check the key and try again.",
              },
            },
      );
    });
  }

  function clearFeedback() {
    setResult((current) => {
      if (
        current?.session !== session ||
        current.state.kind !== "ready" ||
        !current.state.feedback
      )
        return current;
      return { ...current, state: { ...current.state, feedback: undefined } };
    });
  }

  return {
    state,
    run,
    clearFeedback,
    retry: () => setAttempt((value) => value + 1),
  };
}

function agentProviderRequestError(status: number): ApiError {
  return new ApiError("Agent provider request failed.", status);
}
