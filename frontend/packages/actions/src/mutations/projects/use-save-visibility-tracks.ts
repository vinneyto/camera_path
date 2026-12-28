"use client";

import {
  getEditorSession,
  getGetCompiledTrajectoryQueryKey,
  getListSceneObjectsQueryKey,
  patchProjectTimeline,
  type getCompiledTrajectoryResponse,
  type listSceneObjectsResponse,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import type { EditorSettingsAuth } from "@camera-path/api/identity/create-editor-settings-auth";
import { PROJECT_TIMELINE_SESSION_HEADER } from "@camera-path/api/identity/project-timeline-session";
import { readVisibilityTrackCapability } from "@camera-path/api/project/read-visibility-track-capability";
import { visibilityTrackCapabilityKey } from "@camera-path/api/project/use-visibility-track-capability";
import type { VisibilityTrack } from "@camera-path/types/api";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";

export type VisibilityEditorAuthority = Extract<
  EditorSettingsAuth,
  { kind: "editor" }
>;

type VisibilitySave = {
  authority: VisibilityEditorAuthority;
  revision: number;
  etag: string;
  tracks: VisibilityTrack[];
};

export function useSaveVisibilityTracks(projectId: string) {
  const { editorSettingsAuth } = useAuth();
  const client = useQueryClient();
  const readCapability = () =>
    client.getQueryState<boolean>(visibilityTrackCapabilityKey);
  const compiledKey = getGetCompiledTrajectoryQueryKey(projectId);
  const sceneKey = getListSceneObjectsQueryKey(projectId);
  const lifetime = useRef<AbortController | null>(null);
  const saving = useRef(false);
  useLayoutEffect(() => {
    const owner = new AbortController();
    lifetime.current = owner;
    return () => owner.abort();
  }, [projectId]);

  const mutation = useSceneWriteMutation({
    writeScope: "trajectory",
    networkMode: "always", // A reviewed save should fail offline, not queue for reconnect.
    mutationFn: async (
      {
        input,
        signal,
        observed,
      }: {
        input: VisibilitySave;
        signal: AbortSignal;
        observed: ReturnType<typeof readCapability>;
      },
      _context,
      assertAllowed,
    ) => {
      const { authority, etag, revision, tracks } = input;
      const retired = () =>
        new Error(
          "This editor session changed. Review the visibility track again.",
        );
      function assertReviewed() {
        assertAllowed();
        if (signal.aborted || editorSettingsAuth.read() !== authority)
          throw retired();
        // Consult the current cache synchronously, including discoveries made
        // while React has not yet rendered the replacement snapshot.
        const compiled =
          client.getQueryState<getCompiledTrajectoryResponse>(compiledKey);
        const scene = client.getQueryState<listSceneObjectsResponse>(sceneKey);
        if (
          compiled?.status !== "success" ||
          compiled.data?.status !== 200 ||
          compiled.data.data.project_id !== projectId ||
          compiled.data.data.revision !== revision ||
          compiled.data.headers.get("ETag") !== etag ||
          scene?.status !== "success" ||
          scene.data?.status !== 200 ||
          scene.data.headers.get("ETag") !== etag ||
          getLatestObservedProjectRevision(projectId) > revision
        ) {
          throw new Error(
            "The saved scene or timeline changed. Review it before saving again.",
          );
        }
      }

      assertReviewed();
      if (readCapability() !== observed) return false;
      const supported = await readVisibilityTrackCapability(signal).catch(
        () => false,
      );
      assertReviewed();
      // A refetch retires the original attempt even if it recovers to true.
      // A failed save preflight can block this view, never enable a new save.
      if (readCapability() !== observed) return false;
      if (!supported) {
        client.setQueryData(visibilityTrackCapabilityKey, false);
        return false;
      }
      try {
        const session = await getEditorSession({ signal });
        if (
          session.status !== 200 ||
          session.data.session_id !== authority.sessionId
        )
          throw retired();
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw retired();
        throw error;
      }
      assertReviewed();
      if (readCapability() !== observed) return false;

      try {
        // Do not retry or attach the abort signal after dispatch: a response
        // failure does not establish that the write did not commit.
        await patchProjectTimeline(
          projectId,
          { visibility_tracks: tracks },
          {
            headers: {
              "If-Match": etag,
              [PROJECT_TIMELINE_SESSION_HEADER]: authority.sessionId,
            },
          },
        );
      } finally {
        const refetchType =
          !signal.aborted && editorSettingsAuth.read() === authority
            ? "active"
            : "none";
        await Promise.all([
          client.invalidateQueries({
            queryKey: compiledKey,
            exact: true,
            refetchType,
          }),
          client.invalidateQueries({
            queryKey: sceneKey,
            exact: true,
            refetchType,
          }),
        ]);
      }
      return true;
    },
  });

  return {
    isPending: mutation.isPending,
    async save(input: VisibilitySave) {
      const signal = lifetime.current?.signal;
      const observed = readCapability();
      if (
        !signal ||
        signal.aborted ||
        saving.current ||
        observed?.data !== true ||
        observed.status !== "success" ||
        observed.fetchStatus !== "idle" ||
        observed.isInvalidated
      )
        return false;
      saving.current = true;
      try {
        return await mutation.mutateAsync({ input, signal, observed });
      } finally {
        saving.current = false;
      }
    },
  };
}
