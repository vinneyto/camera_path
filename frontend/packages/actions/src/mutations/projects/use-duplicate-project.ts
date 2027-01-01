"use client";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  ApiError,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import type { EditorSettingsAuth } from "@camera-path/api/identity/create-editor-settings-auth";
import { projectApi, projectKeys } from "@camera-path/api/project";
import type { ProjectMetadata } from "@camera-path/types/api";

type Attempt = { projectId: string; revision: number; requestId: string };
type Dispatch = {
  attempt: Attempt;
  key: string;
  actor: Extract<EditorSettingsAuth, { kind: "editor" }>;
  isCurrent: () => boolean;
  accept: (copy: ProjectMetadata) => void;
};

// Keep a fallback across Projects mounts when sessionStorage is blocked.
const attemptsByClient = new WeakMap<QueryClient, Map<string, Attempt>>();
const retryMessage =
  "Could not confirm the project copy. Choose Duplicate project again to retry the same request.";

export function useDuplicateProject() {
  const queryClient = useQueryClient();
  const { editorSettingsAuth } = useAuth();
  const authority = useSyncExternalStore(
    editorSettingsAuth.subscribe,
    editorSettingsAuth.read,
    editorSettingsAuth.read,
  );
  const mounted = useRef<symbol | null>(null);
  const pending = useRef<Dispatch | null>(null);
  useLayoutEffect(() => {
    mounted.current = Symbol();
    return () => {
      mounted.current = null;
    };
  }, []);
  const mutation = useMutation({
    mutationFn: async ({
      attempt,
      key,
      actor,
      isCurrent,
      accept,
    }: Dispatch) => {
      if (!isCurrent()) return;
      let copy: ProjectMetadata;
      try {
        copy = await projectApi.duplicate({
          ...attempt,
          sessionId: actor.sessionId,
        });
      } catch (error) {
        if (isCurrent() && isDefinitive(error)) forgetAttempt(key, attempt);
        throw error;
      }
      if (!isCurrent()) return;
      // Do not acknowledge mere receipt of a 201. Hand it off synchronously to
      // the active navigator before forgetting its replay identity.
      accept(copy);
      rememberProjectRevision(copy.id, copy.revision);
      forgetAttempt(key, attempt);
    },
    retry: false,
    networkMode: "always",
    onSettled: (_data, _error, request) => {
      if (request.isCurrent())
        void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
    },
  });
  function readAttempt(key: string, projectId: string): Attempt | undefined {
    try {
      const saved = sessionStorage.getItem(key);
      if (saved) {
        const { revision, requestId } = JSON.parse(saved);
        if (Number.isSafeInteger(revision) && typeof requestId === "string")
          return { projectId, revision, requestId };
      }
    } catch {
      // Storage may be disabled; continue with the document-local attempt.
    }
    return attemptsByClient.get(queryClient)?.get(key);
  }
  function saveAttempt(key: string, attempt: Attempt) {
    let attempts = attemptsByClient.get(queryClient);
    if (!attempts) attemptsByClient.set(queryClient, (attempts = new Map()));
    attempts.set(key, attempt);
    try {
      sessionStorage.setItem(key, JSON.stringify(attempt));
    } catch {
      // The in-memory attempt remains authoritative in this document.
    }
  }
  function forgetAttempt(key: string, attempt: Attempt) {
    const saved = readAttempt(key, attempt.projectId);
    if (
      saved?.requestId !== attempt.requestId ||
      saved.revision !== attempt.revision
    )
      return;
    attemptsByClient.get(queryClient)?.delete(key);
    try {
      sessionStorage.removeItem(key);
    } catch {
      // The in-memory attempt has already been released.
    }
  }
  function isDefinitive(error: unknown): error is ApiError {
    // A generic route 404 can come from an older backend while the original
    // deployment's receipt is still recoverable after rolling forward.
    return (
      error instanceof ApiError &&
      ([409, 422, 428].includes(error.status) ||
        (error.status === 404 && error.payload?.code === "project_not_found"))
    );
  }
  const visible = mutation.variables?.actor === authority;
  return {
    projectId:
      visible && mutation.isPending
        ? mutation.variables?.attempt.projectId
        : undefined,
    errorMessage:
      visible && mutation.error
        ? isDefinitive(mutation.error)
          ? mutation.error.message
          : retryMessage
        : null,
    duplicate: async (project: ProjectMetadata, accept: Dispatch["accept"]) => {
      const actor = authority;
      const owner = mounted.current;
      if (
        !owner ||
        actor.kind !== "editor" ||
        !actor.userId ||
        editorSettingsAuth.read() !== actor ||
        pending.current?.actor === actor
      )
        return;
      const key = `camera-path:duplicate:${actor.userId}:${project.id}`;
      const attempt = readAttempt(key, project.id) ?? {
        projectId: project.id,
        revision: project.revision,
        requestId: crypto.randomUUID(),
      };
      const request: Dispatch = {
        attempt,
        key,
        actor,
        isCurrent: () =>
          mounted.current === owner && editorSettingsAuth.read() === actor,
        accept,
      };
      pending.current = request;
      try {
        saveAttempt(key, attempt);
        await mutation.mutateAsync(request);
      } catch {
        // If the outcome is unknown, the next click sends the same request.
      } finally {
        if (pending.current === request) pending.current = null;
      }
    },
  };
}
