import type { ReadOrdinaryCommentScope } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import type { EditorStoreApi } from "@camera-path/store/editor-store";
import { readDesktopCommentSelection } from "@camera-path/store/read-desktop-comment-selection";

/** A local photo owns a composer, not a particular query revision. */
export function readOrdinaryCommentScope(
  store: EditorStoreApi,
  selection: object | undefined,
): ReturnType<ReadOrdinaryCommentScope> {
  const state = store.getState();
  const active =
    readDesktopCommentSelection(state) === selection
      ? readDesktopCommentSelection(state)
      : state.mobilePointSelection;
  if (
    !active ||
    active !== selection ||
    state.sceneReview ||
    state.sceneApplyHandoff ||
    state.heldCommentAfter ||
    (state.tool.activeTool !== null && state.tool.activeTool !== "comment")
  )
    return;

  // A deliberately selected comparison and a placement on its virtual geometry
  // retain their exact-side fences; an unrelated proposal does not own this photo.
  if (
    active.kind === "comment"
      ? state.pendingSceneProposalPins.has(active.id) ||
        state.pendingScenePreview?.status.has(active.id)
      : active.hit.preview
  )
    return false;

  return () => {
    const current = store.getState();
    return (
      current.sceneWriteEpoch === state.sceneWriteEpoch &&
      !current.sceneReview &&
      !current.sceneApplyHandoff &&
      !current.heldCommentAfter &&
      current.tool.activeTool === state.tool.activeTool &&
      (readDesktopCommentSelection(current) === active ||
        current.mobilePointSelection === active)
    );
  };
}
