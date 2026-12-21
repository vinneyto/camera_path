import type {
  EditorState,
  EditorStoreApi,
  SavedReviewSelection,
  SceneReviewAfter,
  SceneReviewBase,
  SceneReviewIntent,
} from "@camera-path/store/editor-store";
import type { SceneObject } from "@camera-path/types/api";
import { readDesktopCommentSelection } from "@camera-path/store";
import {
  createCommentSceneApply,
  type ReviewedScenePair,
} from "./create-comment-scene-apply";

export function createSceneReviewActions(store: EditorStoreApi) {
  let scope:
    | {
        projectId: string;
        readBase: () => SceneReviewBase | null;
        isCurrent: (pinId: string) => boolean;
        disconnect: () => void;
      }
    | undefined;
  let controller: AbortController | undefined;
  const apply = createCommentSceneApply((notice) =>
    store.setState({ sceneReviewNotice: notice }),
  );

  function failSceneReview(intent: SceneReviewIntent, text: string) {
    if (store.getState().sceneReview?.intent !== intent) return;
    if (!apply.isBlocked())
      store.setState({ sceneReviewNotice: { kind: "review", text } });
    endSceneReview(intent);
  }

  function selected(state: EditorState, layout: SceneReviewIntent["layout"]) {
    return layout === "mobile"
      ? state.mobilePointSelection
      : readDesktopCommentSelection(state);
  }

  function endSceneReview(intent: SceneReviewIntent) {
    const state = store.getState();
    if (state.sceneReview?.intent !== intent) return;
    const retired = controller;
    controller = undefined;
    store.setState({
      sceneReview: null,
      sceneWriteEpoch: state.sceneWriteEpoch + 1,
    });
    retired?.abort();
  }

  function baseMatches(intent: SceneReviewIntent, base: SceneReviewBase) {
    const canonical = scope?.isCurrent(intent.selection.id)
      ? scope.readBase()
      : null;
    return canonical?.etag === base.etag;
  }

  function getReviewedScenePair(
    after: SceneReviewAfter,
  ): ReviewedScenePair | null {
    const review = store.getState().sceneReview;
    if (
      review?.after !== after ||
      !review.rendered ||
      !review.snapshot?.revision ||
      !baseMatches(after.intent, review.snapshot.base)
    )
      return null;
    return {
      projectId: after.intent.projectId,
      pinId: after.intent.selection.id,
      etag: review.snapshot.base.etag,
      revision: review.snapshot.revision,
      objects: review.snapshot.objects,
    };
  }

  return {
    connectSceneReview(
      projectId: string,
      readBase: () => SceneReviewBase | null,
      isCurrent: (pinId: string) => boolean = () => true,
    ) {
      scope?.disconnect();
      const unsubscribe = store.subscribe((state) => {
        const intent = state.sceneReview?.intent;
        if (intent && selected(state, intent.layout) !== intent.selection)
          endSceneReview(intent);
      });
      const lease = {
        projectId,
        readBase,
        isCurrent,
        disconnect() {
          if (scope !== lease) return;
          scope = undefined;
          unsubscribe();
          const intent = store.getState().sceneReview?.intent;
          if (intent) endSceneReview(intent);
          store.setState({ sceneReviewAvailable: false });
        },
      };
      scope = lease;
      store.setState({ sceneReviewAvailable: true });
      return {
        disconnect: lease.disconnect,
        checkCanonical() {
          const review = store.getState().sceneReview;
          if (
            scope === lease &&
            review &&
            (!isCurrent(review.intent.selection.id) ||
              (review.snapshot &&
                !baseMatches(review.intent, review.snapshot.base)))
          )
            failSceneReview(
              review.intent,
              "The project changed. Start a fresh review.",
            );
        },
      };
    },
    beginSceneReview(
      projectId: string,
      layout: SceneReviewIntent["layout"],
      selection: SavedReviewSelection,
    ) {
      const state = store.getState();
      if (
        scope?.projectId !== projectId ||
        state.sceneReview ||
        apply.isBlocked() ||
        selection.kind !== "comment" ||
        selected(state, layout) !== selection ||
        !scope.isCurrent(selection.id) ||
        state.camera.cameraMode !== "orbit" ||
        state.playback.playing
      )
        return null;
      controller = new AbortController();
      const intent: SceneReviewIntent = {
        projectId,
        layout,
        selection,
        signal: controller.signal,
      };
      // One synchronous transition, before returning to the caller that starts I/O.
      // In particular, do not call setActiveTool: it closes mobile selection.
      store.setState({
        sceneReview: { intent, snapshot: null, after: null, rendered: false },
        sceneReviewNotice: null,
        sceneWriteEpoch: state.sceneWriteEpoch + 1,
        tool: { activeTool: null, pendingCloud: null },
      });
      return intent.signal.aborted ? null : intent;
    },
    provideSceneReview(
      intent: SceneReviewIntent,
      base: SceneReviewBase,
      objects: readonly SceneObject[],
      revision?: number,
    ) {
      const review = store.getState().sceneReview;
      if (review?.intent !== intent || review.snapshot) return false;
      if (
        !baseMatches(intent, base) ||
        scope?.readBase()?.objects !== base.objects
      ) {
        failSceneReview(intent, "The project changed. Start a fresh review.");
        return false;
      }
      const derived = objects.slice();
      store.setState({
        sceneReview: {
          intent,
          snapshot: { base: { ...base }, objects: derived, revision },
          after: { intent, objects: derived },
          rendered: false,
        },
      });
      return true;
    },
    setSceneReviewSide(intent: SceneReviewIntent, side: "before" | "after") {
      const review = store.getState().sceneReview;
      if (
        review?.intent !== intent ||
        !review.snapshot ||
        Boolean(review.after) === (side === "after")
      )
        return;
      if (!baseMatches(intent, review.snapshot.base))
        return endSceneReview(intent);
      store.setState({
        sceneReview: {
          ...review,
          after:
            side === "after"
              ? { intent, objects: review.snapshot.objects }
              : null,
          rendered: false,
        },
      });
    },
    recordSceneReviewFrame(after: SceneReviewAfter, assetsReady = true) {
      const review = store.getState().sceneReview;
      if (
        review?.after !== after ||
        !assetsReady ||
        review.rendered ||
        !review.snapshot ||
        !baseMatches(after.intent, review.snapshot.base)
      )
        return;
      store.setState({ sceneReview: { ...review, rendered: true } });
    },
    invalidateSceneReviewFrame(after: SceneReviewAfter) {
      const review = store.getState().sceneReview;
      if (review?.after === after && review.rendered)
        store.setState({ sceneReview: { ...review, rendered: false } });
    },
    getReviewedScenePair,
    async dispatchSceneReviewApply(
      after: SceneReviewAfter,
      send: Parameters<typeof apply.dispatch>[1],
      refresh: Parameters<typeof apply.dispatch>[2],
    ) {
      const pair = getReviewedScenePair(after);
      if (!pair || apply.isBlocked()) return;
      await apply.dispatch(pair, send, refresh);
      endSceneReview(after.intent);
    },
    retrySceneReviewRefresh: apply.retryRefresh,
    setSceneReviewNotice(intent: SceneReviewIntent, notice: string) {
      failSceneReview(intent, notice);
    },
    dismissSceneReviewNotice() {
      if (!apply.isBlocked()) store.setState({ sceneReviewNotice: null });
    },
    endSceneReview,
  };
}
