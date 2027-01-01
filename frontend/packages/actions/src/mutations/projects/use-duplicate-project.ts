"use client";
import { useLayoutEffect, useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { projectApi, projectKeys } from "@camera-path/api/project";
import type { ProjectMetadata } from "@camera-path/types/api";

type Attempt = { projectId: string; revision: number; requestId: string };

export function useDuplicateProject() {
  const queryClient = useQueryClient();
  const { editorSettingsAuth } = useAuth();
  const mounted = useRef(false);
  const pending = useRef(false);
  const attempts = useRef(new Map<string, Attempt>());
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const mutation = useMutation({
    mutationFn: (attempt: Attempt) => projectApi.duplicate(attempt),
    retry: false,
    networkMode: "always",
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: projectKeys.list() });
    },
  });
  function readAttempt(key: string, projectId: string): Attempt | undefined {
    const active = attempts.current.get(key);
    if (active) return active;
    try {
      const saved = sessionStorage.getItem(key);
      if (!saved) return;
      const { revision, requestId } = JSON.parse(saved);
      if (Number.isSafeInteger(revision) && typeof requestId === "string") {
        return { projectId, revision, requestId };
      }
    } catch {
      // Storage may be disabled; an attempt still survives in this page.
    }
  }
  function saveAttempt(key: string, attempt?: Attempt) {
    if (attempt) attempts.current.set(key, attempt);
    else attempts.current.delete(key);
    try {
      if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt));
      else sessionStorage.removeItem(key);
    } catch {
      // The in-memory attempt remains authoritative in this page.
    }
  }
  function isDefinitive(error: unknown) {
    return (
      error instanceof ApiError && [404, 409, 422, 428].includes(error.status)
    );
  }
  return {
    projectId: mutation.isPending ? mutation.variables?.projectId : undefined,
    errorMessage: mutation.error
      ? isDefinitive(mutation.error)
        ? mutation.error.message
        : "Could not confirm the project copy. Choose Duplicate project again to retry the same request."
      : null,
    duplicate: async (project: ProjectMetadata) => {
      const actor = editorSettingsAuth.read();
      if (actor.kind !== "editor" || !actor.userId || pending.current) return;
      pending.current = true;
      const key = `camera-path:duplicate:${actor.userId}:${project.id}`;
      try {
        const attempt = readAttempt(key, project.id) ?? {
          projectId: project.id,
          revision: project.revision,
          requestId: crypto.randomUUID(),
        };
        saveAttempt(key, attempt);
        const copy = await mutation.mutateAsync(attempt);
        saveAttempt(key);
        if (mounted.current && editorSettingsAuth.read() === actor) return copy;
      } catch (error) {
        if (isDefinitive(error)) saveAttempt(key);
        // If the outcome is unknown, the next click for this source sends the
        // same request and original revision even after a catalogue refresh.
      } finally {
        pending.current = false;
      }
    },
  };
}
