import { readDesktopCommentSelection } from "@camera-path/store";
import type {
  EditorState,
  EditorStoreApi,
  SavedReviewSelection,
  ScenePresentation,
  SceneReviewBase,
} from "@camera-path/store/editor-store";
import type {
  LibraryAsset,
  PendingCommentSceneDiffs,
  SceneObject,
} from "@camera-path/types/api";
import {
  composeCommentSceneDiffs,
  type CommentSceneComposition,
} from "./compose-comment-scene-diffs";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import { samePendingSceneBase } from "./same-pending-scene-base";
import type {
  ReviewedScenePair,
  SceneApplyAccess,
} from "./create-comment-scene-apply";

export function createPendingScenePreviewActions(
  store: EditorStoreApi,
  readBase: () => SceneReviewBase | null | undefined,
  isPinCurrent: (id: string) => boolean,
  editor: (projectId: string) => SceneApplyAccess | undefined,
) {
  let snapshot:
    | {
        base: SceneReviewBase;
        discovery: PendingCommentSceneDiffs;
        assets: ReadonlyMap<string, LibraryAsset>;
        access: SceneApplyAccess;
        combined: CommentSceneComposition;
        failedAsset: boolean;
      }
    | undefined;
  const rejected = new Map<
    string,
    { etag: string; revision: number; reason: string }
  >();

  function clearPendingScenePreview() {
    snapshot = undefined;
    if (store.getState().pendingScenePreview)
      store.setState({ pendingScenePreview: null });
  }

  function current() {
    const base = readBase();
    if (
      !snapshot ||
      !base ||
      editor(snapshot.access.projectId) !== snapshot.access ||
      !samePendingSceneBase(snapshot.base, base)
    )
      return undefined;
    // Keep the latest equivalent transport URLs without a new presentation.
    snapshot.base = base;
    return snapshot;
  }

  function isSelected(state: EditorState, selection: SavedReviewSelection) {
    return (
      state.mobilePointSelection === selection ||
      readDesktopCommentSelection(state) === selection
    );
  }

  function publish(before: SavedReviewSelection | null) {
    if (!snapshot) return;
    const { access, base, discovery, assets, combined } = snapshot;
    const status = combined.status;
    const effectiveBefore =
      before && status.get(before.id)?.state === "included" ? before : null;
    const counterfactual = effectiveBefore
      ? composeCommentSceneDiffs(
          access.projectId,
          base.objects,
          discovery.proposals.filter(
            ({ pin_id }) => status.get(pin_id)?.state === "included",
          ),
          assets,
          {
            beforePinId: effectiveBefore.id,
            pinLinks: new Set(discovery.protected_object_ids),
          },
        )
      : null;
    const notice = store.getState().sceneReviewNotice;
    const staleRejection =
      notice?.kind === "rejected" &&
      notice.pinId &&
      (notice.pair.etag !== base.etag ||
        status.get(notice.pinId)?.revision !== notice.pair.revision);
    store.setState({
      ...(staleRejection && { sceneReviewNotice: null }),
      pendingScenePreview: {
        etag: base.etag,
        presentation: {
          objects: counterfactual?.before ?? combined.after,
          recreatedIds:
            counterfactual?.beforeRecreatedIds ?? combined.afterRecreatedIds,
        },
        status,
        before: effectiveBefore,
        rendered: false,
      },
    });
  }

  function getPendingReviewedPair(
    presentation: ScenePresentation,
    selection: SavedReviewSelection,
  ): ReviewedScenePair | null {
    const state = store.getState();
    const draft = current();
    const preview = state.pendingScenePreview;
    const proposal = draft?.discovery.proposals.find(
      ({ pin_id }) => pin_id === selection.id,
    );
    if (
      !draft ||
      !proposal ||
      preview?.presentation !== presentation ||
      preview.before ||
      !preview.rendered ||
      preview.status.get(selection.id)?.state !== "included" ||
      !isSelected(state, selection) ||
      !isPinCurrent(selection.id) ||
      state.sceneReview ||
      state.camera.cameraMode !== "orbit" ||
      state.playback.playing ||
      state.tool.activeTool !== null
    )
      return null;
    return {
      projectId: draft.access.projectId,
      pinId: selection.id,
      etag: draft.base.etag,
      revision: proposal.revision,
      // Receipt readback must match only the applied draft, never the overlay.
      objects: foldCommentSceneDiff(
        draft.access.projectId,
        draft.base.objects,
        proposal.operations,
        draft.assets,
        new Set(draft.discovery.protected_object_ids),
      ),
    };
  }

  function providePendingScenePreview(
    base: SceneReviewBase,
    discovery: PendingCommentSceneDiffs,
    assets: ReadonlyMap<string, LibraryAsset>,
    access: SceneApplyAccess,
    failedAsset = false,
  ) {
    const canonical = readBase();
    if (
      editor(access.projectId) !== access ||
      !samePendingSceneBase(base, canonical) ||
      !/^"\d+"$/.test(base.etag) ||
      Number(base.etag.slice(1, -1)) !== discovery.scene_revision
    )
      return false;
    const before = store.getState().pendingScenePreview?.before ?? null;
    const proposals = discovery.proposals.filter(({ pin_id, revision }) => {
      const conflict = rejected.get(pin_id);
      if (!conflict) return true;
      if (conflict.etag === base.etag && conflict.revision === revision)
        return false;
      rejected.delete(pin_id);
      return true;
    });
    const combined = composeCommentSceneDiffs(
      access.projectId,
      base.objects,
      proposals,
      assets,
      { pinLinks: new Set(discovery.protected_object_ids) },
    );
    const status = new Map(combined.status);
    for (const { pin_id, revision } of discovery.proposals) {
      const conflict = rejected.get(pin_id);
      if (conflict)
        status.set(pin_id, {
          state: "canonical-conflict",
          revision,
          reason: conflict.reason,
        });
    }
    snapshot = {
      base,
      discovery,
      assets,
      access,
      combined: { ...combined, status },
      failedAsset,
    };
    publish(before);
    return true;
  }

  return {
    clearPendingScenePreview,
    hasFailedPendingSceneAssets: () => current()?.failedAsset === true,
    clearPendingApplyConflicts() {
      rejected.clear();
    },
    recordPendingApplyConflict(pair: ReviewedScenePair, reason: string) {
      if (!editor(pair.projectId)) return;
      const draft = current();
      if (
        draft &&
        (draft.base.etag !== pair.etag ||
          !draft.discovery.proposals.some(
            ({ pin_id, revision }) =>
              pin_id === pair.pinId && revision === pair.revision,
          ))
      ) {
        // Discovery already presented a different pair while Apply was in flight.
        store.setState({ sceneReviewNotice: null });
        return;
      }
      rejected.set(pair.pinId, {
        etag: pair.etag,
        revision: pair.revision,
        reason,
      });
      // The connector may have retired the presentation during the POST.
      // Keep the rejection for this exact pair even during that read gap.
      if (!draft) return;
      providePendingScenePreview(
        draft.base,
        draft.discovery,
        draft.assets,
        draft.access,
        draft.failedAsset,
      );
    },
    checkPendingScenePreview(state = store.getState()) {
      const preview = state.pendingScenePreview;
      if (!preview) return;
      if (!current()) clearPendingScenePreview();
      else if (preview.before && !isSelected(state, preview.before))
        publish(null);
      else if (
        preview.rendered &&
        (state.sceneReview ||
          state.tool.activeTool !== null ||
          state.playback.playing ||
          state.camera.cameraMode !== "orbit")
      )
        store.setState({
          pendingScenePreview: { ...preview, rendered: false },
        });
    },
    providePendingScenePreview,
    setPendingScenePreviewSide(
      selection: SavedReviewSelection,
      side: "before" | "after",
    ) {
      const state = store.getState();
      const preview = state.pendingScenePreview;
      if (
        !current() ||
        !isSelected(state, selection) ||
        !isPinCurrent(selection.id) ||
        preview?.status.get(selection.id)?.state !== "included" ||
        (side === "before" ? preview.before === selection : !preview.before)
      )
        return;
      publish(side === "before" ? selection : null);
    },
    recordPendingSceneFrame(
      presentation: ScenePresentation,
      assetsReady: boolean,
    ) {
      const state = store.getState();
      const preview = state.pendingScenePreview;
      if (
        !assetsReady ||
        !current() ||
        preview?.presentation !== presentation ||
        preview.rendered ||
        preview.before ||
        state.sceneReview ||
        state.tool.activeTool !== null ||
        state.playback.playing ||
        state.camera.cameraMode !== "orbit"
      )
        return;
      store.setState({ pendingScenePreview: { ...preview, rendered: true } });
    },
    invalidatePendingSceneFrame(presentation: ScenePresentation) {
      const preview = store.getState().pendingScenePreview;
      if (preview?.presentation === presentation && preview.rendered)
        store.setState({
          pendingScenePreview: { ...preview, rendered: false },
        });
    },
    failPendingSceneAsset(
      presentation: ScenePresentation,
      object: SceneObject,
    ) {
      const draft = current();
      const preview = store.getState().pendingScenePreview;
      const asset =
        object.library_asset_id && draft?.assets.get(object.library_asset_id);
      if (
        !draft ||
        preview?.presentation !== presentation ||
        !asset ||
        !asset.files.some(({ id }) => id === object.library_asset_file_id) ||
        draft.base.objects.some(
          ({ id, library_asset_file_id }) =>
            id === object.id &&
            library_asset_file_id === object.library_asset_file_id,
        )
      )
        return;
      const assets = new Map(draft.assets);
      assets.set(asset.id, {
        ...asset,
        files: asset.files.filter(
          ({ id }) => id !== object.library_asset_file_id,
        ),
      });
      providePendingScenePreview(
        draft.base,
        draft.discovery,
        assets,
        draft.access,
        true,
      );
    },
    getPendingReviewedPair,
  };
}
