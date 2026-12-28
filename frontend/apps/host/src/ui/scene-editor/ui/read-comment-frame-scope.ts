import { getLatestObservedProjectRevision } from "@camera-path/api/client/orval-fetch";
import type { CommentFrameScope } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import type { EditorStoreApi } from "@camera-path/store/editor-store";
import { readDesktopCommentSelection } from "@camera-path/store/read-desktop-comment-selection";

/** Snapshot the user's choice at activation, not on the next React commit. */
export function readCommentFrameScope(
  store: EditorStoreApi,
  projectId: string,
  selection: object | undefined,
): CommentFrameScope | undefined {
  const state = store.getState();
  const preview = state.pendingScenePreview;
  const isSelected = (current: typeof state) =>
    !!selection &&
    (readDesktopCommentSelection(current) === selection ||
      current.mobilePointSelection === selection);
  const revision = getLatestObservedProjectRevision(projectId);
  if (
    !isSelected(state) ||
    state.sceneReview ||
    state.sceneApplyHandoff ||
    (state.tool.activeTool !== null && state.tool.activeTool !== "comment") ||
    revision < 0 ||
    (preview && preview.etag !== `"${revision}"`) ||
    (state.pendingSceneProposalPins.size && !preview?.status.size)
  )
    return;

  const presentation = preview?.presentation;
  return {
    presentation,
    isCurrent: () => {
      const current = store.getState();
      return (
        current.sceneWriteEpoch === state.sceneWriteEpoch &&
        !current.sceneReview &&
        !current.sceneApplyHandoff &&
        current.tool.activeTool === state.tool.activeTool &&
        current.pendingScenePreview?.presentation === presentation &&
        current.pendingSceneProposalPins === state.pendingSceneProposalPins &&
        isSelected(current) &&
        getLatestObservedProjectRevision(projectId) === revision
      );
    },
    subscribe: store.subscribe,
  };
}
