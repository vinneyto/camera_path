import type { SessionResponse } from "@camera-path/types/api";
import type { QueryClient } from "@tanstack/react-query";
import { editorSessionQueryKey } from "./editor-session-query-key";

export type EditorSettingsAuth =
  | { kind: "bootstrap"; attempt: symbol }
  | { kind: "guest"; attempt?: symbol }
  | { kind: "editor"; sessionId: string; attempt?: symbol }
  | { kind: "unconfirmed" };

/** A synchronous view of accepted session results for personal settings. */
export function createEditorSettingsAuth(client: QueryClient) {
  let bootstrap: { attempt: symbol; signal?: AbortSignal } | undefined = {
    attempt: Symbol(),
  };
  let current: EditorSettingsAuth = {
    kind: "bootstrap",
    attempt: bootstrap.attempt,
  };
  let transitions = 0;
  const listeners = new Set<(auth: EditorSettingsAuth) => void>();

  function publish(next: EditorSettingsAuth) {
    current = next;
    for (const listener of listeners) listener(next);
  }

  function sync(acceptedFetch = false) {
    const state = client.getQueryState<SessionResponse | null>(
      editorSessionQueryKey,
    );
    if (state?.isInvalidated || state?.status === "error")
      bootstrap = undefined;
    if (transitions) return;
    if (state?.status === "success") {
      const attempt =
        acceptedFetch && bootstrap?.signal && !bootstrap.signal.aborted
          ? bootstrap.attempt
          : undefined;
      bootstrap = undefined;
      if (state.data === null) {
        if (current.kind !== "guest") publish({ kind: "guest", attempt });
        return;
      }
      const { session_id, user_id, username } = state.data ?? {};
      if (typeof session_id === "string" && session_id && user_id && username) {
        if (current.kind !== "editor" || current.sessionId !== session_id)
          publish({ kind: "editor", sessionId: session_id, attempt });
        return;
      }
    }
    if (bootstrap) {
      if (current.kind !== "bootstrap" || current.attempt !== bootstrap.attempt)
        publish({ kind: "bootstrap", attempt: bootstrap.attempt });
    } else if (current.kind !== "unconfirmed") {
      publish({ kind: "unconfirmed" });
    }
  }

  return {
    read: () => current,
    subscribe(listener: (auth: EditorSettingsAuth) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observe() {
      // Query cache events are synchronous, even when React batches A → B → A.
      // Only a non-manual success accepted by the cache can confirm a bootstrap.
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        const { queryKey } = event.query;
        if (queryKey.length !== 1 || queryKey[0] !== editorSessionQueryKey[0])
          return;
        // Observer notifications may arrive before the cache's accepted update.
        if (event.type === "updated")
          sync(event.action.type === "success" && !event.action.manual);
        else if (event.type === "removed") {
          bootstrap = undefined;
          sync();
        }
      });
      sync();
      return unsubscribe;
    },
    startAttempt(signal: AbortSignal) {
      if (!bootstrap) return;
      // The first GET owns any edits made before it starts. A cancelled GET
      // (including Strict Mode's first mount) never transfers them to its successor.
      if (bootstrap.signal && bootstrap.signal !== signal)
        bootstrap = { attempt: Symbol() };
      bootstrap.signal = signal;
      signal.addEventListener(
        "abort",
        () => {
          if (bootstrap?.signal !== signal) return;
          bootstrap = { attempt: Symbol() };
          sync();
        },
        { once: true },
      );
      sync();
    },
    beginTransition() {
      bootstrap = undefined;
      transitions++;
      if (current.kind !== "unconfirmed") publish({ kind: "unconfirmed" });
      return () => {
        transitions--;
        sync();
      };
    },
  };
}
