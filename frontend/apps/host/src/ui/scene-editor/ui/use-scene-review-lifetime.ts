"use client";
import { useEditorActions } from "@camera-path/actions";
import {
  getListSceneObjectsQueryKey,
  type listSceneObjectsResponse,
  type listCommentPinsResponse,
  type getCommentThreadResponse,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectId } from "@camera-path/store";
import { useThree } from "@react-three/fiber";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect } from "react";

export function useSceneReviewLifetime(
  canEdit: boolean,
  userId: string | null,
  webgpu: boolean,
) {
  const projectId = useProjectId();
  const client = useQueryClient();
  const { connectSceneReview, connectSceneReviewAuthority } =
    useEditorActions();
  const gl = useThree((s) => s.gl);
  // Keep the project authority separate from the preview/renderer lease.
  // Losing the latter cannot make a dispatched Apply safe to repeat.
  useLayoutEffect(
    () => connectSceneReviewAuthority(projectId, client),
    [projectId, client, connectSceneReviewAuthority],
  );
  useLayoutEffect(() => {
    if (!canEdit) return;
    const canvas = gl.domElement;
    const key = getListSceneObjectsQueryKey(projectId);
    const session = client.getQueryData(editorSessionQueryKey);
    function current() {
      return (
        (webgpu || !gl.getContext().isContextLost()) &&
        client.getQueryData(editorSessionQueryKey) === session &&
        client.getQueryState(editorSessionQueryKey)?.status !== "error"
      );
    }
    function ownsPin(pinId: string) {
      if (!current()) return false;
      const thread = client.getQueryState<getCommentThreadResponse>(
        projectKeys.commentThread(projectId, pinId),
      );
      if (thread?.error instanceof ApiError && thread.error.status === 404)
        return false;
      const pins = client.getQueryData<listCommentPinsResponse>(
        projectKeys.commentPins(projectId),
      );
      if (pins?.status === 200) return pins.data.some(({ id }) => id === pinId);
      return thread?.data?.status === 200 && thread.data.data.pin.id === pinId;
    }
    function connect() {
      if (!current()) return;
      return connectSceneReview(
        projectId,
        () => {
          const scene = client.getQueryState<listSceneObjectsResponse>(key);
          const etag = scene?.data?.headers.get("ETag");
          return scene?.status === "success" &&
            scene.data?.status === 200 &&
            etag &&
            /^"\d+"$/.test(etag) &&
            Number(etag.slice(1, -1)) >=
              getLatestObservedProjectRevision(projectId)
            ? { objects: scene.data.data, etag }
            : null;
        },
        ownsPin,
      );
    }
    let lease = connect();
    const disconnect = () => {
      lease?.disconnect();
      lease = undefined;
    };
    const restore = () => {
      lease ??= connect();
    };
    const unsub = client.getQueryCache().subscribe(() => {
      if (!current()) disconnect();
      else lease?.checkCanonical();
    });
    canvas.addEventListener("webglcontextlost", disconnect);
    canvas.addEventListener("webglcontextrestored", restore);
    canvas.addEventListener("camera-path-device-lost", disconnect);
    window.addEventListener("camera-path-auth-expired", disconnect);
    return () => {
      unsub();
      disconnect();
      canvas.removeEventListener("webglcontextlost", disconnect);
      canvas.removeEventListener("webglcontextrestored", restore);
      canvas.removeEventListener("camera-path-device-lost", disconnect);
      window.removeEventListener("camera-path-auth-expired", disconnect);
    };
  }, [canEdit, userId, projectId, gl, client, connectSceneReview, webgpu]);
}
