import type { EditorState } from "./editor-store";

export function readPreviewTrajectory(state: EditorState) {
  if (state.sceneReview) return undefined;
  return (
    state.sceneApplyHandoff?.held ?? state.pendingScenePreview?.presentation
  )?.trajectory;
}
