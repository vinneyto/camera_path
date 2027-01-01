import type {
  EditorStoreApi,
  ScenePresentation,
} from "@camera-path/store/editor-store";
import type { SceneObject } from "@camera-path/types/api";

export function createCaptureGroupCommentPlacement(store: EditorStoreApi) {
  let generation = 0;
  let watching = false;
  return (
    path: readonly string[],
    rendered: ScenePresentation | undefined,
    saved: readonly SceneObject[],
    revisionIsCurrent: () => boolean,
    rendererIsCurrent: (() => boolean) | undefined,
  ) => {
    const state = store.getState();
    const pending = state.pendingScenePreview?.presentation;
    if (
      !path.length ||
      path !== state.sceneInteraction.groupPath ||
      (pending?.objects === saved ? undefined : pending) !== rendered ||
      state.sceneReview ||
      state.sceneApplyHandoff ||
      (state.camera.cameraMode === "trajectory" &&
        !(
          state.tool.activeTool === "comment" &&
          state.tool.commentPlacementModifier
        )) ||
      state.playback.playing ||
      (state.tool.activeTool !== null && state.tool.activeTool !== "comment") ||
      !revisionIsCurrent() ||
      !rendererIsCurrent?.()
    )
      return;
    if (!watching) {
      // Start on input, not in the actions' React initializer. The observer
      // belongs to this project store, and records even batched round trips.
      watching = true;
      store.subscribe((state, previous) => {
        if (
          state.sceneInteraction.groupPath !==
            previous.sceneInteraction.groupPath ||
          state.pendingScenePreview?.presentation !==
            previous.pendingScenePreview?.presentation ||
          state.sceneApplyHandoff !== previous.sceneApplyHandoff ||
          state.sceneWriteEpoch !== previous.sceneWriteEpoch ||
          state.camera.cameraMode !== previous.camera.cameraMode ||
          state.playback.playing !== previous.playback.playing ||
          (state.tool.activeTool !== previous.tool.activeTool &&
            state.tool.activeTool !== null &&
            state.tool.activeTool !== "comment")
        )
          generation++;
      });
    }
    const captured = generation;
    return () =>
      captured === generation && revisionIsCurrent() && rendererIsCurrent();
  };
}
