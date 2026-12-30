import type {
  EditorStoreApi,
  SceneApplyHandoff,
  ScenePresentation,
} from "@camera-path/store/editor-store";
import type {
  ScenePixelRequest,
  ViewportFrameCapture,
} from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import type { SceneObject } from "@camera-path/types/api";
import type { ViewportTimelineSource } from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import { resolveViewportTimelineVisibility } from "@camera-path/scene-runtime/viewport/resolve-viewport-timeline-visibility";

/** Callbacks recheck live presentation ownership at the moment of native admission. */
export function createScenePresentationAuthority({
  store,
  frameCapture,
  pixelRequest,
  capture,
  evidenceCurrent,
  successor,
  handoff,
  successorCurrent,
  malformedSuccessorVisibility,
  successorVisibilitySource,
  replacementObjects,
  sampleStagedVisibility,
}: {
  store: EditorStoreApi;
  frameCapture: ViewportFrameCapture;
  pixelRequest?: ScenePixelRequest;
  capture?: ScenePresentation;
  evidenceCurrent: () => boolean;
  successor?: ScenePresentation;
  handoff: SceneApplyHandoff | null;
  successorCurrent: boolean;
  malformedSuccessorVisibility: boolean;
  successorVisibilitySource?: ViewportTimelineSource;
  replacementObjects?: readonly SceneObject[];
  sampleStagedVisibility: (
    elapsed: number,
  ) => ReadonlyMap<string, boolean> | undefined;
}) {
  function ownsPresentation(stamp: ScenePresentation) {
    const state = store.getState();
    if (state.sceneApplyHandoff)
      return (
        state.sceneApplyHandoff.held === stamp ||
        state.sceneApplyHandoff.successor === stamp
      );
    return stamp === capture
      ? pixelRequest === frameCapture.readPixelRequest() &&
          !state.sceneReview &&
          evidenceCurrent()
      : (state.sceneReview?.after ??
          state.pendingScenePreview?.presentation ??
          (!state.heldCommentAfterCameraOnly && state.heldCommentAfter)) ===
          stamp;
  }
  function ownsSuccessorCandidate(stamp: ScenePresentation) {
    const state = store.getState();
    const current = state.sceneApplyHandoff;
    return (
      stamp === successor &&
      current?.successor === stamp &&
      current.held === handoff?.held &&
      current.assetRetry === handoff?.assetRetry &&
      state.pendingScenePreview?.presentation === stamp
    );
  }
  function ownsSuccessor(stamp: ScenePresentation) {
    return ownsSuccessorCandidate(stamp) && evidenceCurrent();
  }
  function readPublishedSuccessor() {
    const state = store.getState();
    const receipt = state.pendingScenePreview?.publishedApply;
    return !state.sceneApplyHandoff &&
      !!receipt &&
      receipt.successor === successor &&
      receipt.retry === handoff?.assetRetry
      ? receipt
      : undefined;
  }
  function observePublishedModelRetirement(retire: () => void) {
    return frameCapture.observeRendererSession(() => {
      // The former provisional graph can still be mounted after native ack.
      if (readPublishedSuccessor()?.rendererCurrent() === false) retire();
    });
  }
  function canRecoverSuccessorModel(id: string) {
    if (
      !successor ||
      !successorCurrent ||
      malformedSuccessorVisibility ||
      !ownsSuccessor(successor)
    )
      return false;
    if (!successorVisibilitySource)
      return (
        resolveViewportTimelineVisibility(
          replacementObjects ?? successor.objects,
        ).get(id) === true
      );
    const elapsed = store.getState().playback.elapsed;
    return (
      Number.isFinite(elapsed) &&
      elapsed >= 0 &&
      sampleStagedVisibility(elapsed)?.get(id) === true
    );
  }
  return {
    ownsPresentation,
    ownsSuccessorCandidate,
    ownsSuccessor,
    readPublishedSuccessor,
    observePublishedModelRetirement,
    canRecoverSuccessorModel,
  };
}
