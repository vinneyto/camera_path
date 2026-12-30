import type { EditorState } from "@camera-path/store/editor-store";

/** Arm before a composer opens so its first click can use the existing draw. */
export function hasOrdinaryCommentSurface(
  state: Pick<
    EditorState,
    | "sceneReview"
    | "sceneApplyHandoff"
    | "heldCommentAfter"
    | "tool"
    | "camera"
    | "playback"
  >,
  mobile: boolean,
) {
  return (
    !state.sceneReview &&
    !state.sceneApplyHandoff &&
    !state.heldCommentAfter &&
    (mobile
      ? state.tool.activeTool === null &&
        (!state.playback.playing || state.camera.cameraMode === "trajectory")
      : state.tool.activeTool === null || state.tool.activeTool === "comment")
  );
}
