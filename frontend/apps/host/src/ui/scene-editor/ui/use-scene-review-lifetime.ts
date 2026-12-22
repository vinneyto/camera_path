"use client";
import { useEditorActions } from "@camera-path/actions";
import { connectPendingScenePreview } from "@camera-path/actions/connect-pending-scene-preview";
import {
  getListSceneObjectsQueryKey,
  listSceneObjects,
  type listSceneObjectsResponse,
  type listCommentPinsResponse,
  type getCommentThreadResponse,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { samePendingSceneBase } from "@camera-path/actions/same-pending-scene-base";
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
  const actions = useEditorActions();
  const { connectSceneReviewAuthority } = actions;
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
    let usable = webgpu || !gl.getContext().isContextLost();
    let access: ReturnType<typeof actions.getSceneReviewEditor>;
    function ownsPin(pinId: string) {
      if (!usable || !access?.isCurrent()) return false;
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
    function readBase() {
      const scene = client.getQueryState<listSceneObjectsResponse>(key);
      const etag = scene?.data?.headers.get("ETag");
      return scene?.status === "success" &&
        scene.data?.status === 200 &&
        etag &&
        /^"\d+"$/.test(etag) &&
        Number(etag.slice(1, -1)) >= getLatestObservedProjectRevision(projectId)
        ? { objects: scene.data.data, etag }
        : null;
    }
    let lease: ReturnType<typeof actions.connectSceneReview> | undefined;
    let stopDiscovery: (() => void) | undefined;
    async function refreshAssets(
      signal: AbortSignal,
      ownsCandidate: () => boolean,
      rediscover: boolean,
    ) {
      signal.throwIfAborted();
      const scene = await listSceneObjects(projectId, {
        signal,
        cache: "no-store",
      });
      signal.throwIfAborted();
      if (!ownsCandidate()) return;
      const etag = scene.headers.get("ETag");
      const revision = etag && /^"(\d+)"$/.exec(etag)?.[1];
      const previous = readBase();
      if (
        scene.status !== 200 ||
        !etag ||
        !revision ||
        !Number.isSafeInteger(Number(revision)) ||
        scene.data.some((object) => object.project_id !== projectId) ||
        (previous?.etag === etag &&
          !samePendingSceneBase(previous, { etag, objects: scene.data }))
      )
        throw new Error("Could not refresh the saved scene assets.");
      await client.cancelQueries({ queryKey: key, exact: true });
      signal.throwIfAborted();
      if (!usable || !ownsCandidate()) return;
      if (Number(revision) < getLatestObservedProjectRevision(projectId))
        throw new Error("The saved scene changed during refresh.");
      client.setQueryData(key, scene);
      if (rediscover && ownsCandidate())
        void client.invalidateQueries({
          queryKey: projectKeys.commentPins(projectId),
          refetchType: "none",
        });
    }
    const disconnect = () => {
      usable = false;
      stopDiscovery?.();
      stopDiscovery = undefined;
      lease?.disconnect();
      lease = undefined;
      access = undefined;
    };
    const sync = () => {
      const editor = usable
        ? actions.getSceneReviewEditor(projectId)
        : undefined;
      if (editor !== access) {
        stopDiscovery?.();
        lease?.disconnect();
        lease = undefined;
        access = editor?.subject === userId ? editor : undefined;
        if (access) {
          lease = actions.connectSceneReview(
            projectId,
            readBase,
            ownsPin,
            refreshAssets,
          );
          stopDiscovery = connectPendingScenePreview(
            projectId,
            client,
            access,
            readBase,
            actions,
          );
        }
      }
      lease?.checkCanonical();
    };
    const restore = () => {
      usable = true;
      sync();
    };
    const unsub = client.getQueryCache().subscribe(sync);
    sync();
    canvas.addEventListener("webglcontextlost", disconnect);
    canvas.addEventListener("webglcontextrestored", restore);
    canvas.addEventListener("camera-path-device-lost", disconnect);
    return () => {
      unsub();
      disconnect();
      canvas.removeEventListener("webglcontextlost", disconnect);
      canvas.removeEventListener("webglcontextrestored", restore);
      canvas.removeEventListener("camera-path-device-lost", disconnect);
    };
  }, [canEdit, userId, projectId, gl, client, actions, webgpu]);
}
