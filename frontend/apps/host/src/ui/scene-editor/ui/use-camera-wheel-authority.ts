"use client";

import {
  getGetCompiledTrajectoryQueryKey,
  type GetCompiledTrajectoryQueryResult,
} from "@camera-path/api/client/generated/client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { readPreviewTrajectory } from "@camera-path/store/read-preview-trajectory";
import {
  useEditorStore,
  useProjectId,
  type EditorState,
} from "@camera-path/store";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

export function useCameraWheelAuthority(
  trajectory: CompiledTrajectory | undefined,
) {
  const client = useQueryClient();
  const projectId = useProjectId();
  const trajectoryEpoch = useEditorStore((state) => state.trajectoryWriteEpoch);
  const { editorSettingsAuth: session } = useAuth();
  const auth = useSyncExternalStore(
    session.subscribe,
    session.read,
    session.read,
  );
  const { frameCapture } = useViewportServices();

  // The chosen clock belongs to the committed surface. A live mode change can
  // take effect immediately, but a new display needs its own committed clock.
  return (state: EditorState, canvas: HTMLCanvasElement) => {
    if (
      !trajectory ||
      trajectory.project_id !== projectId ||
      auth.kind === "transition" ||
      session.read() !== auth ||
      state.trajectoryWriteEpoch !== trajectoryEpoch ||
      state.sceneApplyHandoff ||
      state.heldCommentAfter ||
      !frameCapture.capturePresentedRenderer(canvas)
    )
      return false;

    const preview = readPreviewTrajectory(state);
    if (preview) return preview === trajectory;
    const pending = state.pendingScenePreview;
    if (
      pending &&
      !pending.before &&
      pending.pairedCommentCamera &&
      pending.pairedCommentCamera !== trajectory
    )
      return false;
    const saved = client.getQueryState<GetCompiledTrajectoryQueryResult>(
      getGetCompiledTrajectoryQueryKey(projectId),
    );
    return (
      saved?.status === "success" &&
      saved.data?.status === 200 &&
      saved.data.data === trajectory
    );
  };
}
