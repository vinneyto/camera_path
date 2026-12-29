"use client";
import { useEditorActions } from "@camera-path/actions";
import { connectPendingScenePreview } from "@camera-path/actions/connect-pending-scene-preview";
import type { ScenePreviewAccess } from "@camera-path/actions/scene-preview-types";
import {
  getGetProjectQueryKey,
  getGetPublicCommentThreadQueryKey,
  getListSceneObjectsQueryKey,
  type listAnchorsResponse,
  type listSceneObjectsResponse,
  type listCommentPinsResponse,
  type getCommentThreadResponse,
  type getPublicCommentThreadResponse,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { sameSceneApplyHandoffBase } from "@camera-path/actions/same-scene-apply-handoff-base";
import { readSceneApplyAssetLeases } from "@camera-path/api/resources/read-scene-apply-asset-leases";
import { useProjectId } from "@camera-path/store";
import type { Anchor } from "@camera-path/types/project";
import { useThree } from "@react-three/fiber";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect } from "react";
import { readViewportProject } from "./read-viewport-project";

export function useSceneReviewLifetime(
  canEdit: boolean,
  userId: string | null,
  loading: boolean,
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
    if (loading) return;
    const canvas = gl.domElement;
    const key = getListSceneObjectsQueryKey(projectId);
    let usable = webgpu || !gl.getContext().isContextLost();
    let access: ScenePreviewAccess | undefined;
    let publicOwner: AbortController | undefined;
    function ownsPin(pinId: string) {
      if (!usable || !access?.isCurrent()) return false;
      const thread = client.getQueryState<
        getCommentThreadResponse | getPublicCommentThreadResponse
      >(
        canEdit
          ? projectKeys.commentThread(projectId, pinId)
          : getGetPublicCommentThreadQueryKey(projectId, pinId),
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
      const anchors = client.getQueryData<listAnchorsResponse>(
        projectKeys.anchors(projectId),
      );
      const etag = scene?.data?.headers.get("ETag");
      const project = readViewportProject(
        client.getQueryState(getGetProjectQueryKey(projectId)),
        projectId,
      );
      return scene?.status === "success" &&
        scene.data?.status === 200 &&
        etag &&
        project?.headers.get("ETag") === etag &&
        /^"\d+"$/.test(etag) &&
        Number(etag.slice(1, -1)) >= getLatestObservedProjectRevision(projectId)
        ? {
            objects: scene.data.data,
            etag,
            appearance: project.data.viewport_appearance,
            anchors:
              anchors?.status === 200 ? (anchors.data as Anchor[]) : undefined,
          }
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
      const previous = readBase();
      if (!previous) throw new Error("The saved scene changed during refresh.");
      const scene = await readSceneApplyAssetLeases(projectId, signal);
      signal.throwIfAborted();
      if (!ownsCandidate()) return;
      const etag = scene.headers.get("ETag");
      if (
        !etag ||
        !Number.isSafeInteger(Number(etag.slice(1, -1))) ||
        scene.data.some((object) => object.project_id !== projectId) ||
        !sameSceneApplyHandoffBase(previous, {
          etag,
          objects: scene.data,
          appearance: previous.appearance,
        })
      )
        throw new Error("Could not refresh the saved scene assets.");
      await client.cancelQueries({ queryKey: key, exact: true });
      signal.throwIfAborted();
      if (!usable || !ownsCandidate()) return;
      // An intervening canonical read can install newer leases before rediscovery
      // stages a successor. Don't overwrite that cache with this older sample.
      const current = readBase();
      if (
        current?.etag !== previous.etag ||
        current.objects !== previous.objects
      )
        throw new Error("The saved scene changed during refresh.");
      client.setQueryData(key, scene);
      if (rediscover && ownsCandidate())
        void client.invalidateQueries({
          queryKey: projectKeys.commentPins(projectId),
          refetchType: "none",
        });
    }
    const retire = () => {
      stopDiscovery?.();
      stopDiscovery = undefined;
      publicOwner?.abort();
      publicOwner = undefined;
      lease?.disconnect();
      lease = undefined;
      access = undefined;
    };
    const disconnect = () => {
      usable = false;
      retire();
    };
    const sync = () => {
      const editor =
        usable && canEdit ? actions.getSceneReviewEditor(projectId) : undefined;
      const next = editor?.subject === userId ? editor : undefined;
      const viewer = usable && !canEdit;
      if (viewer ? !access : next !== access) {
        retire();
        access = next;
        if (viewer) {
          const owner = new AbortController();
          publicOwner = owner;
          access = {
            projectId,
            signal: owner.signal,
            isCurrent: () =>
              usable && publicOwner === owner && !owner.signal.aborted,
          };
        }
        if (access) {
          lease = actions.connectSceneReview(
            projectId,
            readBase,
            ownsPin,
            canEdit ? refreshAssets : undefined,
            viewer,
          );
          stopDiscovery = connectPendingScenePreview(
            projectId,
            client,
            access,
            readBase,
            actions,
            viewer,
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
  }, [canEdit, userId, loading, projectId, gl, client, actions, webgpu]);
}
