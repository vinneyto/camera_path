import {
  getGetCompiledTrajectoryQueryKey,
  getGetProjectQueryKey,
  getListSceneObjectsQueryKey,
} from "@camera-path/api/client/generated/client";
import { observeProjectRevision } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import type { PresentedDesktopCamera } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useCameraState, useProjectId } from "@camera-path/store";
import type {
  PendingScenePreview,
  ScenePresentation,
} from "@camera-path/store/editor-store";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";
import { readCanonicalViewportFrame } from "./read-canonical-viewport-frame";

/** Live source ownership for desktop contact, independent of wheel and touch. */
export function useDesktopCommentCameraSource({
  enabled,
  trajectory,
  etag,
  after,
  pending,
}: {
  enabled: boolean;
  trajectory?: CompiledTrajectory;
  etag?: string;
  after?: ScenePresentation;
  pending: PendingScenePreview | null;
}) {
  const client = useQueryClient();
  const projectId = useProjectId();
  const store = useEditorStoreApi();
  const { cameraMode } = useCameraState();
  const { editorSettingsAuth: session } = useAuth();
  const { frameCapture } = useViewportServices();
  const authority = useRef<
    () => {
      epoch: object;
      canonical: ReturnType<typeof readCanonicalViewportFrame>;
    }
  >(undefined);

  useLayoutEffect(() => {
    if (!enabled) return;
    let epoch = {};
    let canonical = readCanonicalViewportFrame(client, projectId);
    function refreshCanonical() {
      const next = readCanonicalViewportFrame(client, projectId);
      if (
        next.revision !== canonical.revision ||
        next.trajectory !== canonical.trajectory ||
        !!next.scene !== !!canonical.scene ||
        !!next.project !== !!canonical.project
      )
        epoch = {};
      canonical = next;
    }
    const keys = [
      getGetCompiledTrajectoryQueryKey(projectId)[0],
      getGetProjectQueryKey(projectId)[0],
      getListSceneObjectsQueryKey(projectId)[0],
    ];
    // The cache notifies synchronously, including A → B → the same A before
    // React commits. Refetching unchanged metadata does not change this epoch.
    const stopQueries = client.getQueryCache().subscribe(({ query }) => {
      if (keys.some((key) => key === query.queryKey[0])) refreshCanonical();
    });
    const stopRevision = observeProjectRevision(projectId, refreshCanonical);
    const stopStore = store.subscribe((state, previous) => {
      const next = state.pendingScenePreview;
      const last = previous.pendingScenePreview;
      if (
        state.camera.cameraMode !== previous.camera.cameraMode ||
        state.playback !== previous.playback ||
        state.touchCameraLook !== previous.touchCameraLook ||
        (state.tool.activeTool === null ||
          state.tool.activeTool === "comment") !==
          (previous.tool.activeTool === null ||
            previous.tool.activeTool === "comment") ||
        state.sceneReview !== previous.sceneReview ||
        state.sceneApplyHandoff !== previous.sceneApplyHandoff ||
        state.heldCommentAfter !== previous.heldCommentAfter ||
        state.commentSurfaceEpoch !== previous.commentSurfaceEpoch ||
        state.sceneWriteEpoch !== previous.sceneWriteEpoch ||
        next?.presentation !== last?.presentation ||
        next?.etag !== last?.etag ||
        next?.before !== last?.before ||
        next?.pairedCommentCamera !== last?.pairedCommentCamera
      )
        epoch = {};
    });
    function retire() {
      epoch = {};
    }
    const stopPixels = frameCapture.observePixelRequest(retire);
    const stopSession = session.subscribe(retire);
    authority.current = () => ({ epoch, canonical });
    return () => {
      authority.current = undefined;
      stopStore();
      stopQueries();
      stopRevision();
      stopPixels();
      stopSession();
    };
  }, [client, enabled, projectId, frameCapture, store, session]);

  return (): PresentedDesktopCamera | undefined => {
    const sample = authority.current?.();
    const canonical = sample?.canonical;
    const live = store.getState();
    const preview = live.pendingScenePreview;
    if (
      !sample ||
      session.read().kind !== "editor" ||
      cameraMode !== "trajectory" ||
      live.camera.cameraMode !== cameraMode ||
      live.playback.playing ||
      (live.tool.activeTool !== null && live.tool.activeTool !== "comment") ||
      live.sceneReview ||
      live.sceneApplyHandoff ||
      live.heldCommentAfter ||
      frameCapture.readPixelRequest() ||
      !canonical?.scene ||
      !canonical.project ||
      !canonical.trajectory ||
      etag !== canonical.scene.headers.get("ETag") ||
      !trajectory ||
      trajectory.project_id !== projectId ||
      trajectory.revision !== canonical.revision ||
      preview?.presentation !== pending?.presentation ||
      preview?.etag !== pending?.etag ||
      preview?.before !== pending?.before ||
      preview?.pairedCommentCamera !== pending?.pairedCommentCamera ||
      (after && (after !== preview?.presentation || preview.etag !== etag)) ||
      trajectory !== (after?.trajectory ?? canonical.trajectory)
    )
      return;

    return {
      trajectory,
      playback: live.playback,
      sourceEpoch: sample.epoch,
      isCurrent: () => authority.current?.().epoch === sample.epoch,
    };
  };
}
