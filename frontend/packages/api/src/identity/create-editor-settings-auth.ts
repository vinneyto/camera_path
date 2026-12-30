import type { SessionResponse } from "@camera-path/types/api";
import {
  CancelledError,
  isCancelledError,
  type QueryClient,
} from "@tanstack/react-query";
import { editorSessionQueryKey } from "./editor-session-query-key";

const sessionQuery = { queryKey: editorSessionQueryKey, exact: true };

export type EditorSettingsAuth =
  | { kind: "bootstrap"; attempt: symbol }
  | { kind: "failed"; attempt?: symbol }
  | { kind: "guest"; attempt?: symbol }
  | { kind: "editor"; sessionId: string; userId?: string; attempt?: symbol }
  | { kind: "transition" }
  | { kind: "unconfirmed" };

/** A synchronous view of accepted session results for personal settings. */
export function createEditorSettingsAuth(client: QueryClient) {
  let bootstrap: symbol | undefined = Symbol();
  let check: AbortSignal | undefined;
  let current: EditorSettingsAuth = {
    kind: "bootstrap",
    attempt: bootstrap,
  };
  let transitions = 0;
  let credentialFence:
    { writes: number; done: PromiseWithResolvers<void> } | undefined;
  // Preserve ordinary startup cache behavior. After a credential boundary,
  // only an owned query result (or an explicit guest) can confirm settings.
  const initialCache = Symbol();
  let ownedResult: unknown = initialCache;
  const listeners = new Set<(auth: EditorSettingsAuth) => void>();

  function canReadSession() {
    return credentialFence === undefined;
  }

  function publish(next: EditorSettingsAuth) {
    current = next;
    for (const listener of listeners) listener(next);
  }

  function retireCheck() {
    bootstrap = undefined;
    check = undefined;
  }

  function sync(completed?: { attempt?: symbol }, keepFailure = true) {
    const state = client.getQueryState<SessionResponse | null>(
      editorSessionQueryKey,
    );
    if (transitions) return;
    if (
      state?.status === "success" &&
      (ownedResult === initialCache || state.data === ownedResult)
    ) {
      const attempt = completed?.attempt;
      bootstrap = undefined;
      if (state.data === null) {
        if (current.kind !== "guest") publish({ kind: "guest", attempt });
        return;
      }
      const { session_id, user_id, username } = state.data ?? {};
      if (typeof session_id === "string" && session_id && user_id && username) {
        if (current.kind !== "editor" || current.sessionId !== session_id)
          publish({
            kind: "editor",
            sessionId: session_id,
            userId: user_id,
            attempt,
          });
        return;
      }
    }
    if (completed) {
      // Only a completed discovery can release a queued renderer choice locally.
      // Keep failure mode through a retry, but don't carry intents into it.
      if (current.kind !== "failed")
        publish({ kind: "failed", attempt: completed.attempt });
    } else if (bootstrap) {
      if (current.kind !== "bootstrap" || current.attempt !== bootstrap)
        publish({ kind: "bootstrap", attempt: bootstrap });
    } else if (
      current.kind !== "unconfirmed" &&
      (!keepFailure || current.kind !== "failed")
    ) {
      publish({ kind: "unconfirmed" });
    }
  }

  return {
    canReadSession,
    read: () => current,
    subscribe(listener: (auth: EditorSettingsAuth) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    observe() {
      // Query cache events are synchronous, even when React batches A → B → A.
      // Only the result of an owned fetch accepted by the cache can settle an intent.
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        const { queryKey } = event.query;
        if (queryKey.length !== 1 || queryKey[0] !== editorSessionQueryKey[0])
          return;
        if (event.type === "removed") {
          retireCheck();
          if (ownedResult !== initialCache) ownedResult = undefined;
          sync(undefined, false);
        } else if (event.type === "updated") {
          const action = event.action;
          if (
            action.type === "invalidate" ||
            (action.type === "success" && action.manual)
          ) {
            retireCheck();
            sync(undefined, false);
          } else if (action.type === "error" || action.type === "success") {
            const completed =
              check &&
              !check.aborted &&
              (action.type === "success" || !isCancelledError(action.error))
                ? { attempt: bootstrap }
                : undefined;
            if (
              ownedResult !== initialCache &&
              completed &&
              action.type === "success"
            )
              ownedResult = action.data;
            retireCheck();
            sync(completed);
          } else {
            sync();
          }
        }
      });
      sync();
      return unsubscribe;
    },
    startAttempt(signal: AbortSignal) {
      if (!canReadSession()) {
        // A scheduled interval or imperative query fetch can bypass enabled.
        // Cancel the retryer itself so neither data nor an error enters cache.
        void client.cancelQueries(sessionQuery);
        throw new CancelledError({ revert: true });
      }
      // The first GET owns any edits made before it starts. A cancelled GET
      // (including Strict Mode's first mount) never transfers them to its successor.
      if (bootstrap && check && check !== signal) bootstrap = Symbol();
      check = signal;
      const query = client.getQueryCache().find(sessionQuery);
      signal.addEventListener(
        "abort",
        () => {
          if (check !== signal) return;
          check = undefined;
          if (bootstrap) {
            // An unobserved GET (e.g. Strict Mode's rehearsal mount) can be
            // replaced with a fresh startup attempt. If still mounted after
            // cancellation, there is no startup owner to wait for anymore.
            bootstrap = query?.getObserversCount() === 0 ? Symbol() : undefined;
            sync();
          }
        },
        { once: true },
      );
      sync();
    },
    beginTransition() {
      retireCheck();
      ownedResult = undefined;
      transitions++;
      const fence = (credentialFence ??= {
        writes: 0,
        done: Promise.withResolvers<void>(),
      });
      fence.writes++;
      if (current.kind !== "transition") publish({ kind: "transition" });
      const cancelled = client.cancelQueries(sessionQuery);
      let held = true;
      function releaseReads() {
        if (!held) return;
        held = false;
        if (--fence.writes === 0) {
          credentialFence = undefined;
          fence.done.resolve();
        }
      }
      return {
        cancelled,
        confirmGuest() {
          releaseReads();
          ownedResult = null;
          client.setQueryData(editorSessionQueryKey, null);
        },
        async refresh() {
          releaseReads();
          while (credentialFence) await credentialFence.done.promise;
          // Any fetch now admitted used post-outcome credentials. Keep settings
          // in transition until confirmation settles, without invalidating a
          // valid read started by the observer in the meantime.
          await client.refetchQueries(
            { ...sessionQuery, type: "active" },
            { cancelRefetch: false },
          );
        },
        finish() {
          releaseReads();
          transitions--;
          sync();
        },
      };
    },
  };
}
