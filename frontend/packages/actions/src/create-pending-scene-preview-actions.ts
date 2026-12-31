import { readDesktopCommentSelection } from "@camera-path/store";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import type {
  CommentPreviewHit,
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";
import type {
  EditorState,
  EditorStoreApi,
  PendingScenePreview,
  SavedReviewSelection,
  ScenePresentation,
  SceneApplyHandoff,
  SceneReviewBase,
} from "@camera-path/store/editor-store";
import type {
  CommentThreadCreate,
  PendingCommentSceneDiffs,
  PublicPendingScenePreviews,
  PublicScenePreviewAsset,
  SceneObject,
} from "@camera-path/types/api";
import {
  composeCommentSceneDiffs,
  type CommentSceneComposition,
} from "./compose-comment-scene-diffs";
import { commentSceneProposalKey } from "./comment-scene-proposal-key";
import { indexCommentSceneProposals } from "./index-comment-scene-proposals";
import { foldCommentSceneDiff } from "./fold-comment-scene-diff";
import { foldViewportAppearance } from "./fold-viewport-appearance";
import { samePendingSceneBase } from "./same-pending-scene-base";
import { sameCommentAfterDiscovery } from "./same-comment-after-discovery";
import { pendingSceneAssetIdentity } from "./pending-scene-asset-identity";
import { sameSceneApplyHandoffBase } from "./same-scene-apply-handoff-base";
import { PublicPreviewFiles } from "./public-preview-files";
import type {
  ReviewedScenePair,
  SceneApplyAccess,
} from "./create-comment-scene-apply";
import type {
  ScenePreviewAccess,
  ScenePreviewAsset,
} from "./scene-preview-types";
import { sceneProposalAssetReferences } from "./scene-proposal-asset-references";

type Discovery = PendingCommentSceneDiffs | PublicPendingScenePreviews;
type PlacementDraft = Extract<
  DesktopCommentSelection | MobilePointSelection,
  { kind: "surface" }
>;
type CommentFrame = {
  readonly presentation: ScenePresentation;
  readonly cameraMode: EditorState["camera"]["cameraMode"];
  readonly rendererCurrent?: () => boolean;
  trajectory: SceneApplyHandoff["heldTrajectory"];
  suspendedHit?: CommentPreviewHit;
};
type CommentAfterHold = {
  access: ScenePreviewAccess;
  base: SceneReviewBase;
  discovery: Discovery;
  pinIds: readonly string[];
  files: string;
  assets: ReadonlyMap<string, ScenePreviewAsset>;
  trajectory: SceneApplyHandoff["heldTrajectory"];
  presentation: ScenePresentation;
  rendererCurrent: () => boolean;
  revision: number;
  proposalId?: string;
  confirmedPin?: string;
  latestDiscovery?: { data: Discovery; producer: AbortSignal };
  successor?: {
    discovery: Discovery;
    publish: () => boolean;
    discard: () => void;
  };
  timeout: ReturnType<typeof setTimeout>;
  deadlineElapsed?: true;
};
export type CommentAfterBase = {
  base: SceneReviewBase;
  camera?: NonNullable<SceneApplyHandoff["heldTrajectory"]>;
  cameraChanged?: boolean;
};
type PreviewBasis = {
  base: SceneReviewBase;
  access: ScenePreviewAccess;
  usable: ReadonlyMap<string, ScenePreviewAsset>;
};

export function createPendingScenePreviewActions(
  store: EditorStoreApi,
  readBase: () => SceneReviewBase | null | undefined,
  isPinCurrent: (id: string) => boolean,
  editor: (projectId: string) => SceneApplyAccess | undefined,
  refreshAssets: (
    signal: AbortSignal,
    ownsCandidate: () => boolean,
    rediscover: boolean,
  ) => Promise<void> = async () => {
    throw new Error("Scene refresh is unavailable.");
  },
  readCommentAfterBase: (
    previous: SceneReviewBase,
    revision: number,
    trajectory: SceneApplyHandoff["heldTrajectory"],
  ) => CommentAfterBase | undefined = (previous, revision) => {
    const now = readBase();
    return now &&
      (now.etag === previous.etag || now.etag === `"${revision + 1}"`) &&
      samePendingSceneBase(previous, { ...now, etag: previous.etag })
      ? { base: now }
      : undefined;
  },
) {
  let snapshot:
    | (PreviewBasis & {
        discovery: Discovery;
        index: ReturnType<typeof indexCommentSceneProposals>;
        assets: ReadonlyMap<string, ScenePreviewAsset>;
        combined: CommentSceneComposition;
        failedAssets: readonly SceneObject[];
        blockedPublic: readonly PublicScenePreviewAsset[];
      })
    | undefined;
  let refreshingRoute:
    { basis: PreviewBasis; selection: SavedReviewSelection | null } | undefined;
  // Keep the user's choice across a read gap, not its old frame or write authority.
  let beforePreference:
    | {
        access: ScenePreviewAccess;
        selection: SavedReviewSelection;
        key: string;
        revision: number;
      }
    | undefined;
  let drawn:
    | {
        presentation: ScenePresentation;
        trajectory: SceneApplyHandoff["heldTrajectory"];
      }
    | undefined;
  let commentFrame: CommentFrame | undefined;
  let commentAfter: CommentAfterHold | undefined;
  const commentHits = new WeakMap<CommentPreviewHit, CommentFrame>();
  let beforePlacement: PlacementDraft | undefined;
  let handoff:
    | {
        pair: ReviewedScenePair;
        access: SceneApplyAccess;
        verified?: SceneReviewBase;
        triedAssetRecovery?: boolean;
        assetRefresh?: AbortController;
      }
    | undefined;
  const rejected = new Map<
    string,
    { etag: string; revision: number; reason: string }
  >();
  let publicOwner:
    { access: ScenePreviewAccess; files: PublicPreviewFiles } | undefined;
  const publicPresentations = new WeakMap<
    ScenePresentation,
    Map<string, PublicScenePreviewAsset>
  >();
  const leasedRenderLists = new WeakMap<
    ScenePresentation,
    ScenePresentation["objects"]
  >();

  function retireCommentAfter() {
    clearTimeout(commentAfter?.timeout);
    commentAfter?.successor?.discard();
    commentAfter = undefined;
  }

  function dropCommentAfter() {
    retireCommentAfter();
    if (store.getState().heldCommentAfter)
      store.setState({
        heldCommentAfter: null,
        heldCommentAfterTrajectory: null,
        heldCommentAfterCameraOnly: false,
      });
  }

  function readHeldCommentAfterBase(state: EditorState) {
    const hold = commentAfter;
    return hold &&
      hold.access === editor(hold.access.projectId) &&
      hold.rendererCurrent() &&
      hold.pinIds.every(isPinCurrent) &&
      !state.sceneReview &&
      !state.sceneApplyHandoff &&
      state.camera.cameraMode === "orbit" &&
      !state.playback.playing &&
      (state.tool.activeTool === null || state.tool.activeTool === "comment")
      ? readCommentAfterBase(hold.base, hold.revision, hold.trajectory)
      : undefined;
  }

  function settleCommentAfter(state = store.getState()) {
    const hold = commentAfter;
    if (!hold) return false;
    const held = readHeldCommentAfterBase(state);
    if (!held) {
      dropCommentAfter();
      return false;
    }
    const { camera, cameraChanged } = held;
    const successor = hold.successor;
    if (
      hold.confirmedPin &&
      successor &&
      camera?.revision === successor.discovery.scene_revision &&
      successor.publish()
    )
      return true;
    // A changed paired camera retires the old graph immediately, not the
    // verified candidate or the fence waiting for the real POST receipt.
    if (
      state.heldCommentAfter === hold.presentation &&
      camera &&
      (cameraChanged || state.heldCommentAfterCameraOnly) &&
      state.heldCommentAfterTrajectory !== camera
    )
      store.setState({
        heldCommentAfterCameraOnly: true,
        heldCommentAfterTrajectory: camera,
      });
    return false;
  }

  function sameTrajectory(
    previous: ScenePresentation["trajectory"],
    next: ScenePresentation["trajectory"],
  ) {
    return (
      previous === next ||
      (!!previous &&
        !!next &&
        JSON.stringify(previous) === JSON.stringify(next))
    );
  }

  function transitionTrajectory(
    next: ScenePresentation["trajectory"],
    owner?: string,
  ) {
    const state = store.getState();
    const previous = state.pendingScenePreview;
    const sameOwner = previous?.trajectoryOwner?.key === owner;
    if (sameOwner && sameTrajectory(previous?.presentation.trajectory, next))
      return {};
    const available = !!next?.position_segments.length;
    const interaction = state.sceneInteraction;
    return {
      trajectoryWriteEpoch: state.trajectoryWriteEpoch + 1,
      playback:
        next?.timeline || previous?.presentation.trajectory?.timeline
          ? { ...state.playback, playing: false }
          : { elapsed: 0, pathPosition: 0, playing: false },
      ...(!available &&
        !next?.timeline && { camera: { cameraMode: "orbit" as const } }),
      ...((!available || !sameOwner) && {
        previewTrajectorySelected: false,
        sceneInteraction: {
          ...interaction,
          hoveredObjectId:
            interaction.hoveredObjectId === trajectoryObjectId
              ? null
              : interaction.hoveredObjectId,
          selectedTarget:
            interaction.selectedTarget?.kind === "object" &&
            interaction.selectedTarget.id === trajectoryObjectId
              ? null
              : interaction.selectedTarget,
        },
      }),
    };
  }

  function selectedTrajectoryReview(state: EditorState) {
    const pins = state.pendingScenePreview?.trajectoryOwner?.pinIds;
    const mobile = state.mobilePointSelection;
    const desktop = readDesktopCommentSelection(state);
    if (mobile?.kind === "comment" && pins?.includes(mobile.id)) return mobile;
    if (desktop?.kind === "comment" && pins?.includes(desktop.id))
      return desktop;
    return null;
  }

  function retainRoute(
    state: EditorState,
    { discovery, access }: { discovery: Discovery; access: ScenePreviewAccess },
  ): PendingScenePreview | undefined {
    const preview = state.pendingScenePreview;
    const source = snapshot ?? refreshingRoute?.basis;
    const base = readBase();
    const selection = selectedTrajectoryReview(state);
    if (
      !base ||
      !source ||
      source.access !== access ||
      !access.isCurrent() ||
      !preview?.trajectoryOwner ||
      !preview.presentation.trajectory ||
      state.sceneApplyHandoff ||
      state.sceneReview ||
      state.tool.activeTool !== null ||
      (preview.before && preview.before !== selection) ||
      (refreshingRoute && refreshingRoute.selection !== selection) ||
      !samePendingSceneBase(source.base, base) ||
      base.etag !== `"${discovery.scene_revision}"`
    )
      return;
    const index = indexCommentSceneProposals(
      access.projectId,
      discovery.proposals,
    );
    const proposals = index.entries
      .filter(({ key, proposal }) => {
        const conflict = rejected.get(key);
        return (
          conflict?.etag !== base.etag ||
          conflict.revision !== proposal.revision
        );
      })
      .map(({ proposal }) => proposal);
    const entry = index.entries.find(
      ({ key }) => key === preview.trajectoryOwner?.key,
    );
    if (!entry) return;
    const owner = entry.proposal;
    if (
      !owner.camera_projection?.trajectory ||
      (selection
        ? !entry.pinIds.includes(selection.id) || !isPinCurrent(selection.id)
        : !entry.pinIds.some(isPinCurrent))
    )
      return;
    if (
      "preview_assets" in discovery &&
      sceneProposalAssetReferences(owner).some(
        ({ asset_id, file_id }) =>
          !discovery.preview_assets.some(
            (file) => file.asset_id === asset_id && file.file_id === file_id,
          ),
      )
    )
      return;
    // Discovery can prove a route was deleted, replaced or made incompatible
    // before waiting for Library files. Cached leases are only a fold input:
    // no proposal-owned geometry, pipeline or Apply handle survives this gap.
    const folded = composeCommentSceneDiffs(
      access.projectId,
      base.objects,
      proposals,
      source.usable,
      {
        beforePinId: preview.before?.id,
        pinLinks: new Set(discovery.protected_object_ids),
        sceneEtag: base.etag,
        appearance: base.appearance,
      },
    );
    if (
      folded.status.get(owner.pin_id)?.state !== "included" ||
      !sameTrajectory(preview.presentation.trajectory, folded.beforeTrajectory)
    )
      return;
    refreshingRoute = {
      basis: { base, access, usable: source.usable },
      selection,
    };
    return {
      etag: base.etag,
      presentation: {
        objects: base.objects,
        trajectory: preview.presentation.trajectory,
        appearance: base.appearance,
      },
      trajectoryOwner: { key: entry.key, pinIds: entry.pinIds },
      before: preview.before,
      status: new Map(),
      rendered: false,
    };
  }

  function clearPendingScenePreview({
    resetPresence = false,
    refresh,
    revalidate = false,
  }: {
    resetPresence?: boolean;
    refresh?: { discovery: Discovery; access: ScenePreviewAccess };
    revalidate?: boolean;
  } = {}) {
    const state = store.getState();
    const held =
      !resetPresence &&
      (refresh || revalidate) &&
      !commentAfter?.deadlineElapsed &&
      readHeldCommentAfterBase(state);
    const visual = held ? (commentAfter?.presentation ?? null) : null;
    const cameraOnly = Boolean(
      held && (held.cameraChanged || state.heldCommentAfterCameraOnly),
    );
    if (!visual) retireCommentAfter();
    else commentAfter?.successor?.discard();
    if (resetPresence) beforePreference = undefined;
    const retained = refresh && retainRoute(state, refresh);
    if (!retained) refreshingRoute = undefined;
    // Retire acquired bytes and cancel transport before renderer teardown.
    // A PNG may already have an owner even if the fold never published.
    publicOwner?.files.suspend();
    snapshot = undefined;
    drawn = undefined;
    commentFrame = undefined;
    beforePlacement = undefined;
    const { pendingSceneProposalPins, pendingScenePreview, sceneApplyHandoff } =
      state;
    if (
      pendingScenePreview ||
      state.heldCommentAfter !== visual ||
      sceneApplyHandoff?.successor ||
      (resetPresence && pendingSceneProposalPins.size)
    )
      store.setState({
        ...(!retained && transitionTrajectory(undefined)),
        ...(resetPresence && { pendingSceneProposalPins: new Set<string>() }),
        pendingScenePreview: retained ?? null,
        heldCommentAfter: visual,
        heldCommentAfterCameraOnly: cameraOnly,
        heldCommentAfterTrajectory: visual
          ? cameraOnly
            ? (held && held.camera) || state.heldCommentAfterTrajectory
            : (commentAfter?.trajectory ?? null)
          : null,
        ...(visual &&
          !state.heldCommentAfter && {
            commentSurfaceEpoch: state.commentSurfaceEpoch + 1,
          }),
        sceneApplyHandoff: sceneApplyHandoff
          ? withSuccessor(sceneApplyHandoff, undefined)
          : null,
      });
    return !!retained;
  }

  function clearSceneApplyHandoff() {
    finishSceneApplyHandoff();
  }

  function finishSceneApplyHandoff(
    publishedApply?: PendingScenePreview["publishedApply"],
  ) {
    handoff?.assetRefresh?.abort();
    handoff = undefined;
    const { sceneApplyHandoff, pendingScenePreview } = store.getState();
    if (sceneApplyHandoff)
      store.setState({
        sceneApplyHandoff: null,
        ...(publishedApply &&
          pendingScenePreview?.presentation === publishedApply.successor && {
            pendingScenePreview: { ...pendingScenePreview, publishedApply },
          }),
      });
  }

  function withSuccessor(
    active: SceneApplyHandoff,
    successor: ScenePresentation | undefined,
  ) {
    if (active.successor === successor) return active;
    handoff?.assetRefresh?.abort();
    if (handoff) handoff.assetRefresh = undefined;
    return {
      ...active,
      successor,
      assetRecovery: active.assetRecovery ? ("retry" as const) : undefined,
    };
  }

  function candidate() {
    const { pendingScenePreview } = store.getState();
    const job = handoff;
    const verified = job?.verified;
    const draft = current();
    if (
      !job ||
      !verified ||
      !draft ||
      draft.access !== job.access ||
      draft.index.entries.some(
        ({ key }) =>
          key ===
          commentSceneProposalKey(
            job.pair.projectId,
            job.pair.pinId,
            job.pair.proposalId,
          ),
      ) ||
      draft.discovery.scene_revision < Number(verified.etag.slice(1, -1)) ||
      (draft.base.etag === verified.etag &&
        !sameSceneApplyHandoffBase(verified, draft.base))
    )
      return;
    return pendingScenePreview?.presentation;
  }

  function updateHandoffCandidate() {
    const active = store.getState().sceneApplyHandoff;
    if (!active) return;
    const successor = candidate();
    if (successor !== active.successor)
      store.setState({ sceneApplyHandoff: withSuccessor(active, successor) });
  }

  async function recoverAssets(active: SceneApplyHandoff, automatic: boolean) {
    const job = handoff;
    if (
      store.getState().sceneApplyHandoff !== active ||
      !job?.verified ||
      editor(job.access.projectId) !== job.access ||
      job.assetRefresh ||
      (automatic ? !active.successor : active.assetRecovery !== "retry") ||
      active.successor !== candidate()
    )
      return;
    job.triedAssetRecovery = true;
    const refresh = new AbortController();
    job.assetRefresh = refresh;
    const ownsCandidate = () => {
      const currentHandoff = store.getState().sceneApplyHandoff;
      return (
        handoff === job &&
        job.assetRefresh === refresh &&
        !refresh.signal.aborted &&
        editor(job.access.projectId) === job.access &&
        currentHandoff?.held === active.held &&
        currentHandoff.successor === active.successor
      );
    };
    store.setState({
      sceneApplyHandoff: { ...active, assetRecovery: "refreshing" },
    });
    try {
      await refreshAssets(
        AbortSignal.any([
          refresh.signal,
          job.access.signal,
          AbortSignal.timeout(10_000),
        ]),
        ownsCandidate,
        !active.successor,
      );
      // Publishing new availability retires the ordinary preview and may
      // stage a new successor. Let that renderer use the new lease; never
      // send a retry token or set recovery state on behalf of the retired one.
      if (!ownsCandidate()) return;
      // Re-sample leases and restart failed loads only, even when the server
      // issues the identical URL (e.g. the local Library).
      store.setState({
        sceneApplyHandoff: {
          ...active,
          assetRecovery: active.successor ? undefined : "retry",
          assetRetry: {},
        },
      });
    } catch {
      if (ownsCandidate())
        store.setState({
          sceneApplyHandoff: { ...active, assetRecovery: "retry" },
        });
    } finally {
      if (job.assetRefresh === refresh) job.assetRefresh = undefined;
    }
  }

  function current() {
    const base = readBase();
    if (
      !snapshot ||
      !base ||
      !snapshot.access.isCurrent() ||
      !samePendingSceneBase(snapshot.base, base)
    )
      return undefined;
    // Keep the latest equivalent transport URLs without a new presentation.
    snapshot.base = base;
    return snapshot;
  }

  function currentCommentPlacementPresentation() {
    const state = store.getState();
    const draft = current();
    if (
      !draft ||
      editor(draft.access.projectId) !== draft.access ||
      state.sceneReview ||
      state.sceneApplyHandoff ||
      state.heldCommentAfter ||
      (state.camera.cameraMode === "orbit"
        ? state.playback.playing ||
          (state.tool.activeTool !== null &&
            state.tool.activeTool !== "comment")
        : state.tool.activeTool !== null &&
          !(
            state.tool.activeTool === "comment" &&
            state.tool.commentPlacementModifier &&
            !state.playback.playing
          ))
    )
      return;
    return state.pendingScenePreview?.presentation;
  }

  function currentCommentFrame() {
    if (
      commentFrame &&
      (commentFrame.presentation !== currentCommentPlacementPresentation() ||
        commentFrame.cameraMode !== store.getState().camera.cameraMode ||
        commentFrame.rendererCurrent?.() === false)
    )
      commentFrame = undefined;
    return commentFrame;
  }

  function currentCommentAfterRefreshFrame() {
    const state = store.getState();
    // Placement in Camera View does not grant the Orbit-only Send bridge.
    if (state.camera.cameraMode === "orbit" && !state.playback.playing)
      return currentCommentFrame();
  }

  function isCommentPreviewHitCurrent(hit: CommentPreviewHit) {
    const frame = currentCommentFrame();
    return !!frame && !frame.suspendedHit && commentHits.get(hit) === frame;
  }

  function invalidatePendingSceneDraw(presentation: ScenePresentation) {
    if (drawn?.presentation === presentation) drawn = undefined;
    const preview = store.getState().pendingScenePreview;
    if (preview?.presentation === presentation && preview.rendered)
      store.setState({
        pendingScenePreview: { ...preview, rendered: false },
      });
  }

  function isSelected(
    state: EditorState,
    selection: SavedReviewSelection | PlacementDraft,
  ) {
    return (
      state.mobilePointSelection === selection ||
      readDesktopCommentSelection(state) === selection
    );
  }

  function fileFor(
    assets: ReadonlyMap<string, ScenePreviewAsset>,
    object: SceneObject,
  ) {
    const asset =
      object.library_asset_id && assets.get(object.library_asset_id);
    if (
      !asset ||
      asset.id !== object.library_asset_id ||
      asset.status !== "ready"
    )
      return;
    return asset.files.find(
      ({ id, format }) =>
        id === object.library_asset_file_id && format === object.format,
    );
  }

  function isSavedFile(
    saved: SceneObject | undefined,
    object: SceneObject,
  ): saved is SceneObject {
    return (
      !!saved &&
      saved.id === object.id &&
      saved.library_asset_id === object.library_asset_id &&
      saved.library_asset_file_id === object.library_asset_file_id &&
      saved.format === object.format
    );
  }

  function withCurrentLeases(
    presentation: ScenePresentation,
    base: SceneReviewBase,
    assets: ReadonlyMap<string, ScenePreviewAsset>,
  ) {
    const { objects, recreatedIds } = presentation;
    const previous = leasedRenderLists.get(presentation) ?? objects;
    const saved = new Map(base.objects.map((object) => [object.id, object]));
    let next: SceneObject[] | undefined;
    for (const [index, object] of objects.entries()) {
      const canonical = saved.get(object.id);
      const url =
        isSavedFile(canonical, object) &&
        !recreatedIds?.has(object.id) &&
        canonical.download_url
          ? canonical.download_url
          : fileFor(assets, object)?.download_url;
      const downloadUrl = url || object.download_url;
      if (downloadUrl === previous[index]!.download_url) continue;
      next ??= previous.slice();
      next[index] =
        downloadUrl === object.download_url
          ? object
          : { ...object, download_url: downloadUrl };
    }
    // Held After samples live leases on every render. Replacing an unchanged
    // list would rebuild world matrices and feed its layout bounds back into
    // that same render. Only share the list within the exact presentation.
    if (!next) return previous;
    leasedRenderLists.set(presentation, next);
    return next;
  }

  function publish(
    before: SavedReviewSelection | null,
    pairedCommentCamera?: CommentAfterBase["camera"],
  ) {
    if (!snapshot) return;
    retireCommentAfter();
    commentFrame = undefined;
    beforePlacement = undefined;
    const { access, base, discovery, assets, combined, index } = snapshot;
    const status = combined.status;
    const effectiveBefore =
      before &&
      isSelected(store.getState(), before) &&
      status.get(before.id)?.state === "included"
        ? before
        : null;
    const beforeProposal =
      effectiveBefore && index.byPin.get(effectiveBefore.id);
    beforePreference =
      effectiveBefore && beforeProposal
        ? {
            selection: effectiveBefore,
            access,
            key: beforeProposal.key,
            revision: beforeProposal.proposal.revision,
          }
        : undefined;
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
            sceneEtag: base.etag,
            appearance: base.appearance,
          },
        )
      : null;
    const notice = store.getState().sceneReviewNotice;
    const staleRejection =
      notice?.kind === "rejected" &&
      notice.pinId &&
      (notice.pair.etag !== base.etag ||
        status.get(notice.pinId)?.revision !== notice.pair.revision);
    const trajectory = counterfactual
      ? counterfactual.beforeTrajectory
      : combined.afterTrajectory;
    // Composition admits at most one trajectory proposal. An omitted
    // counterfactual does not own the canonical trajectory shown in its place.
    const route = trajectory
      ? index.entries.find(
          ({ proposal }) =>
            proposal.camera_projection?.trajectory &&
            status.get(proposal.pin_id)?.state === "included",
        )
      : undefined;
    const trajectoryOwner = route && { key: route.key, pinIds: route.pinIds };
    const previous = store.getState().pendingScenePreview;
    // Keep an active playback loop on the same input across equivalent reads.
    const presentation: ScenePresentation = {
      objects: counterfactual?.before ?? combined.after,
      appearance: counterfactual
        ? counterfactual.beforeAppearance
        : combined.afterAppearance,
      trajectory:
        previous?.trajectoryOwner?.key === trajectoryOwner?.key &&
        sameTrajectory(previous?.presentation.trajectory, trajectory)
          ? previous?.presentation.trajectory
          : trajectory,
      recreatedIds:
        counterfactual?.beforeRecreatedIds ?? combined.afterRecreatedIds,
      draftPlacements:
        counterfactual?.beforePlacements ?? combined.afterPlacements,
      commentSurfaces:
        counterfactual?.beforeCommentSurfaces ?? combined.afterCommentSurfaces,
      draftAnchors: counterfactual?.beforeAnchors ?? combined.afterAnchors,
    };
    if ("preview_assets" in discovery)
      publicPresentations.set(
        presentation,
        new Map(
          discovery.preview_assets.map((file) => [file.download_url, file]),
        ),
      );
    store.setState({
      ...transitionTrajectory(presentation.trajectory, trajectoryOwner?.key),
      ...(staleRejection && { sceneReviewNotice: null }),
      heldCommentAfter: null,
      heldCommentAfterTrajectory: null,
      heldCommentAfterCameraOnly: false,
      pendingScenePreview: {
        etag: base.etag,
        presentation,
        pairedCommentCamera,
        status,
        trajectoryOwner,
        pipelines: counterfactual?.beforePipelines ?? combined.afterPipelines,
        before: effectiveBefore,
        rendered: false,
      },
    });
    updateHandoffCandidate();
  }

  function getPendingReviewedPair(
    presentation: ScenePresentation,
    selection: SavedReviewSelection,
  ): ReviewedScenePair | null {
    const state = store.getState();
    const draft = current();
    const preview = state.pendingScenePreview;
    const entry = draft?.index.byPin.get(selection.id);
    const proposal = entry?.proposal;
    const status = preview?.status.get(selection.id);
    const standalone = draft?.combined.standalone.get(selection.id);
    // The presentation identifies a current generation, not a render receipt.
    // Either side reviews the same compatible proposal against the saved base.
    if (
      !draft ||
      editor(draft.access.projectId) !== draft.access ||
      !!handoff ||
      !entry ||
      !proposal ||
      (proposal.projection !== undefined && !standalone) ||
      preview?.presentation !== presentation ||
      (preview.before && preview.before !== selection) ||
      status?.state !== "included" ||
      status.revision !== proposal.revision ||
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
      ...(proposal.proposal_id !== undefined && {
        proposalId: proposal.proposal_id,
        pinIds: entry.pinIds,
      }),
      etag: draft.base.etag,
      revision: proposal.revision,
      ...(proposal.projection && { structural: true as const }),
      ...(proposal.camera_projection && { camera: proposal.camera_projection }),
      ...(proposal.operations.some(({ op }) => op === "create_anchor") && {
        createsAnchors: true as const,
      }),
      // Receipt readback must match the admitted standalone draft, never the overlay.
      appearance: foldViewportAppearance(
        draft.base.appearance,
        proposal.operations,
      ),
      objects: standalone
        ? withCurrentLeases(standalone, draft.base, draft.assets)
        : foldCommentSceneDiff(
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
    discovery: PendingCommentSceneDiffs | PublicPendingScenePreviews,
    assets: ReadonlyMap<string, ScenePreviewAsset>,
    access: ScenePreviewAccess,
    failedAssets?: readonly SceneObject[],
    producer?: AbortSignal,
  ): boolean {
    const canonical = readBase();
    if (
      producer?.aborted ||
      !access.isCurrent() ||
      !samePendingSceneBase(base, canonical) ||
      !Number.isSafeInteger(discovery.scene_revision) ||
      discovery.scene_revision < 0 ||
      base.etag !== `"${discovery.scene_revision}"`
    )
      return false;
    const hold = commentAfter;
    const heldBase =
      hold?.access === access && readHeldCommentAfterBase(store.getState());
    let pairedCommentCamera: CommentAfterBase["camera"];
    if (
      hold &&
      heldBase &&
      store.getState().heldCommentAfter === hold.presentation &&
      discovery.scene_revision === hold.revision + 1
    ) {
      // Only a discovery request may supply the successor to a held frame.
      if (!producer) return false;
      const { camera } = heldBase;
      if (!hold.confirmedPin || camera?.revision !== discovery.scene_revision) {
        // Discovery owns no camera authority. Keep its verified inputs private
        // until the compiled query can be paired with this exact saved base.
        // The producer may be replaced at the very same scene revision. Its
        // signal outlives completion of the GETs, until the next generation.
        hold.successor?.discard();
        const onProducerAbort = () => {
          if (commentAfter !== hold || hold.successor !== successor) return;
          successor.discard();
          // A replacement may hang at the same revision. If this candidate
          // was the only reason to wait past the deadline, fall back now.
          if (hold.deadlineElapsed) dropCommentAfter();
        };
        const successor = {
          discovery,
          publish: () =>
            providePendingScenePreview(
              base,
              discovery,
              assets,
              access,
              failedAssets,
              producer,
            ),
          discard() {
            producer.removeEventListener("abort", onProducerAbort);
            if (hold.successor === successor) hold.successor = undefined;
          },
        };
        hold.successor = successor;
        producer.addEventListener("abort", onProducerAbort, { once: true });
        return true;
      }
      pairedCommentCamera = camera;
    }
    const index = indexCommentSceneProposals(
      access.projectId,
      discovery.proposals,
    );
    const savedSide = beforePreference;
    const selected = savedSide && index.byPin.get(savedSide.selection.id);
    const before =
      store.getState().pendingScenePreview?.before ??
      (savedSide?.access === access &&
      isSelected(store.getState(), savedSide.selection) &&
      selected?.key === savedSide.key &&
      selected.proposal.revision === savedSide.revision
        ? savedSide.selection
        : null);
    const proposals = index.entries
      .filter(({ key, proposal }) => {
        const conflict = rejected.get(key);
        if (!conflict) return true;
        if (
          conflict.etag === base.etag &&
          conflict.revision === proposal.revision
        )
          return false;
        rejected.delete(key);
        return true;
      })
      .map(({ proposal }) => proposal);
    const blockedPublic =
      "preview_assets" in discovery
        ? publicOwner?.access === access
          ? publicOwner.files.blocked(discovery.preview_assets)
          : discovery.preview_assets
        : [];
    const usable = new Map(assets);
    function removeFile(
      assetId: string | null | undefined,
      fileId: string | null | undefined,
    ) {
      const asset = assetId && usable.get(assetId);
      if (asset)
        usable.set(asset.id, {
          ...asset,
          files: asset.files.filter(({ id }) => id !== fileId),
        });
    }
    for (const file of blockedPublic) removeFile(file.asset_id, file.file_id);
    for (const failed of failedAssets ?? [])
      removeFile(failed.library_asset_id, failed.library_asset_file_id);
    const combined = composeCommentSceneDiffs(
      access.projectId,
      base.objects,
      proposals,
      usable,
      {
        pinLinks: new Set(discovery.protected_object_ids),
        sceneEtag: base.etag,
        appearance: base.appearance,
      },
    );
    const status = new Map(combined.status);
    for (const [pinId, { key, proposal }] of index.byPin) {
      const conflict = rejected.get(key);
      if (conflict)
        status.set(pinId, {
          state: "canonical-conflict",
          revision: proposal.revision,
          reason: conflict.reason,
        });
    }
    snapshot = {
      base,
      discovery,
      index,
      assets,
      usable,
      access,
      combined: { ...combined, status },
      failedAssets: failedAssets ?? [],
      blockedPublic,
    };
    refreshingRoute = undefined;
    publish(before, pairedCommentCamera);
    return true;
  }

  return {
    clearPendingScenePreview,
    captureCommentAfterRefresh() {
      // TanStack may queue the mutation. Do not select whatever After happens
      // to be painted when that older submission finally reaches transport.
      const basis = current();
      const frame = currentCommentAfterRefreshFrame();
      if (!basis || !frame?.rendererCurrent?.()) return;
      return () =>
        current() === basis && currentCommentAfterRefreshFrame() === frame;
    },
    beginCommentAfterRefresh(
      projectId: string,
      revision: number,
      {
        preview_hit,
        pinId,
      }: Pick<CommentThreadCreate, "preview_hit"> & { pinId?: string },
    ) {
      // Invoked at actual create/reply dispatch. Retain the graph only if this
      // renderer has already shown the exact composed After; never a draft
      // side, an unpainted graph, or a proposed camera/marker/pipeline frame.
      const basis = current();
      const frame = currentCommentAfterRefreshFrame();
      const preview = store.getState().pendingScenePreview;
      if (
        commentAfter ||
        !basis ||
        basis.access !== editor(projectId) ||
        (pinId !== undefined && !isPinCurrent(pinId)) ||
        basis.base.etag !== `"${revision}"` ||
        !frame?.rendererCurrent?.() ||
        frame.suspendedHit ||
        preview?.presentation !== frame.presentation ||
        preview.before ||
        preview.presentation.objects === basis.base.objects ||
        preview.presentation.trajectory ||
        preview.presentation.draftAnchors?.length ||
        preview.pipelines?.size ||
        (preview_hit &&
          !basis.index.entries.some(
            ({ proposal, pinIds }) =>
              proposal.proposal_id === preview_hit.proposal_id &&
              proposal.revision === preview_hit.revision &&
              pinIds.some(isPinCurrent),
          ))
      )
        return;
      const hold: CommentAfterHold = {
        access: basis.access,
        base: basis.base,
        discovery: basis.discovery,
        pinIds: [
          ...basis.index.byPin.keys(),
          ...(pinId === undefined ? [] : [pinId]),
        ],
        files: pendingSceneAssetIdentity(basis.discovery, basis.assets),
        assets: basis.assets,
        trajectory: frame.trajectory,
        presentation: frame.presentation,
        rendererCurrent: frame.rendererCurrent,
        revision,
        proposalId: preview_hit?.proposal_id,
        timeout: setTimeout(() => {
          if (commentAfter !== hold) return;
          // Keep the original deadline even while the exact current candidate
          // waits for its receipt and paired camera. Supersession cannot
          // borrow that exception or renew the hold.
          hold.deadlineElapsed = true;
          if (!hold.successor) dropCommentAfter();
        }, 15_000),
      };
      commentAfter = hold;
      return (receipt?: { revision: number; pinId: string }) => {
        if (commentAfter !== hold) return;
        if (
          !receipt ||
          receipt.revision !== revision + 1 ||
          (pinId !== undefined && receipt.pinId !== pinId)
        )
          return dropCommentAfter();
        hold.confirmedPin = receipt.pinId;
        const latest = hold.latestDiscovery;
        if (
          latest &&
          !latest.producer.aborted &&
          !sameCommentAfterDiscovery(
            hold.access.projectId,
            hold.discovery,
            latest.data,
            hold.proposalId,
            receipt.pinId,
          )
        )
          return dropCommentAfter();
        settleCommentAfter();
      };
    },
    checkCommentAfterDiscovery(
      discovery: Discovery,
      access: ScenePreviewAccess,
      producer: AbortSignal,
      assets?: ReadonlyMap<string, ScenePreviewAsset>,
    ) {
      const hold = commentAfter;
      if (!hold || hold.access !== access || producer.aborted) return;
      if (
        !readHeldCommentAfterBase(store.getState()) ||
        !sameCommentAfterDiscovery(
          hold.access.projectId,
          hold.discovery,
          discovery,
          hold.proposalId,
          hold.confirmedPin,
        ) ||
        // Compare file metadata in the admitted proposal order; discovery
        // may reorder entries, but just proved the same file references.
        (assets &&
          pendingSceneAssetIdentity(hold.discovery, assets) !== hold.files)
      )
        return dropCommentAfter();
      if (
        hold.latestDiscovery?.producer !== producer ||
        discovery.scene_revision >= hold.latestDiscovery.data.scene_revision
      )
        hold.latestDiscovery = { data: discovery, producer };
    },
    confirmPublicSceneAssets(
      files: readonly PublicScenePreviewAsset[],
      access: ScenePreviewAccess,
    ) {
      if (!access.isCurrent()) return;
      if (publicOwner?.access !== access) {
        publicOwner?.files.suspend();
        publicOwner = { access, files: new PublicPreviewFiles(access) };
      }
      return publicOwner.files.confirm(files);
    },
    recordPendingSceneProposalPins(
      { proposals }: PendingCommentSceneDiffs,
      access: ScenePreviewAccess,
    ) {
      if (
        !access.isCurrent() ||
        ("subject" in access && editor(access.projectId) !== access)
      )
        return;
      const current = store.getState().pendingSceneProposalPins;
      const next = new Set(
        indexCommentSceneProposals(access.projectId, proposals).byPin.keys(),
      );
      if (
        next.size !== current.size ||
        [...next].some((id) => !current.has(id))
      )
        store.setState({ pendingSceneProposalPins: next });
    },
    clearSceneApplyHandoff,
    holdAppliedPresentation(
      pair: ReviewedScenePair,
      access: SceneApplyAccess,
      presentation: ScenePresentation,
    ) {
      const draft = current();
      if (
        !draft ||
        draft.access !== access ||
        drawn?.presentation !== presentation ||
        store.getState().pendingScenePreview?.presentation !== presentation
      )
        return;
      const job = { pair, access };
      handoff = job;
      store.setState({
        sceneApplyHandoff: {
          held: presentation,
          heldTrajectory: drawn.trajectory,
          base: draft.base,
          heldAnchors: pair.createsAnchors
            ? (draft.base.anchors ?? [])
            : undefined,
        },
      });
      return {
        verified(base: SceneReviewBase) {
          if (handoff !== job || !access.isCurrent()) return;
          handoff.verified = base;
          updateHandoffCandidate();
        },
        reject() {
          if (handoff === job) clearSceneApplyHandoff();
        },
      };
    },
    completeSceneApplyHandoff(
      successor: ScenePresentation,
      rendererCurrent?: () => boolean,
    ) {
      if (rendererCurrent?.() === false) return;
      const active = store.getState().sceneApplyHandoff;
      if (active?.successor === successor && candidate() === successor)
        finishSceneApplyHandoff(
          rendererCurrent
            ? { successor, retry: active.assetRetry, rendererCurrent }
            : undefined,
        );
    },
    failSceneApplyAsset(successor: ScenePresentation, object: SceneObject) {
      const active = store.getState().sceneApplyHandoff;
      const job = handoff;
      if (
        !job ||
        active?.successor !== successor ||
        candidate() !== successor ||
        !object.library_asset_file_id ||
        successor.recreatedIds?.has(object.id) ||
        !snapshot?.base.objects.some((saved) => isSavedFile(saved, object))
      )
        return false;
      if (job.assetRefresh) return true;
      if (!job.triedAssetRecovery) void recoverAssets(active, true);
      else if (active.assetRecovery !== "retry")
        store.setState({
          sceneApplyHandoff: { ...active, assetRecovery: "retry" },
        });
      return true;
    },
    retrySceneApplyAssets(active: SceneApplyHandoff) {
      return recoverAssets(active, false);
    },
    renewPendingSceneAssets(
      assets: ReadonlyMap<string, ScenePreviewAsset>,
      access: ScenePreviewAccess,
    ) {
      const draft = current();
      if (!draft || draft.access !== access) return false;
      if ("preview_assets" in draft.discovery) {
        const blocked = publicOwner?.files.blocked(
          draft.discovery.preview_assets,
        );
        if (
          blocked?.length !== draft.blockedPublic.length ||
          blocked?.some((file, i) => file !== draft.blockedPublic[i])
        )
          return providePendingScenePreview(
            draft.base,
            draft.discovery,
            assets,
            access,
          );
      }
      const stillFailed = draft.failedAssets.filter((failed) => {
        const renewed = fileFor(assets, failed)?.download_url;
        return !renewed || renewed === failed.download_url;
      });
      if (stillFailed.length !== draft.failedAssets.length)
        return providePendingScenePreview(
          draft.base,
          draft.discovery,
          assets,
          access,
          stillFailed,
        );
      // Transport-only changes do not publish or invalidate the reviewed frame.
      draft.assets = assets;
      return true;
    },
    readPendingSceneRenderObjects(
      presentation: ScenePresentation,
      canonical?: SceneReviewBase,
      sampledSavedObjects?: SceneReviewBase["objects"],
    ) {
      const state = store.getState();
      const hold = commentAfter;
      if (
        state.heldCommentAfter === presentation &&
        !state.heldCommentAfterCameraOnly &&
        hold?.presentation === presentation &&
        hold.access.isCurrent()
      ) {
        const held = readCommentAfterBase(
          hold.base,
          hold.revision,
          hold.trajectory,
        );
        if (held && !held.cameraChanged) {
          const { base } = held;
          // Subscribe the display to URL renewal without trusting a sample
          // from a render that predates the scoped query state.
          const objects =
            sampledSavedObjects === base.objects
              ? sampledSavedObjects
              : base.objects;
          return withCurrentLeases(
            presentation,
            { ...base, objects },
            hold.assets,
          );
        }
      }
      const draft = snapshot;
      if (
        !draft ||
        !draft.access.isCurrent() ||
        store.getState().pendingScenePreview?.presentation !== presentation
      )
        return presentation.objects;
      const base =
        canonical && samePendingSceneBase(canonical, draft.base)
          ? canonical
          : draft.base;
      return withCurrentLeases(presentation, base, draft.assets);
    },
    clearPendingApplyConflicts() {
      rejected.clear();
    },
    recordPendingApplyConflict(pair: ReviewedScenePair, reason: string) {
      if (!editor(pair.projectId)) return;
      const draft = current();
      const key = commentSceneProposalKey(
        pair.projectId,
        pair.pinId,
        pair.proposalId,
      );
      if (
        draft &&
        (draft.base.etag !== pair.etag ||
          !draft.index.entries.some(
            (entry) =>
              entry.key === key && entry.proposal.revision === pair.revision,
          ))
      ) {
        // Discovery already presented a different pair while Apply was in flight.
        store.setState({ sceneReviewNotice: null });
        return;
      }
      rejected.set(key, {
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
        draft.failedAssets,
      );
    },
    checkPendingScenePreview(state = store.getState(), previous?: EditorState) {
      currentCommentFrame();
      if (settleCommentAfter(state)) return;
      if (beforePreference && !isSelected(state, beforePreference.selection))
        beforePreference = undefined;
      const preview = state.pendingScenePreview;
      if (!preview) return;
      const desktop = readDesktopCommentSelection(state);
      const mobile = state.mobilePointSelection;
      if (previous) {
        const oldDesktop = readDesktopCommentSelection(previous);
        const oldMobile = previous.mobilePointSelection;
        if (desktop !== oldDesktop || mobile !== oldMobile) {
          const opened = desktop !== oldDesktop ? desktop : mobile;
          const hit = opened?.kind === "surface" && opened.hit.preview;
          if (
            opened?.kind === "surface" &&
            hit &&
            isCommentPreviewHitCurrent(hit)
          ) {
            // Opening the normal placement composer closes the saved thread.
            // Keep its exact comparison frame for this draft, not the thread
            // selection or Apply authority. Do not transfer a hit to After.
            if (preview.before && isSelected(previous, preview.before))
              beforePlacement = opened;
          } else {
            commentFrame = undefined;
            beforePlacement = undefined;
          }
        }
      }
      if (!current()) {
        const held = refreshingRoute;
        if (
          !held ||
          !held.basis.access.isCurrent() ||
          !samePendingSceneBase(held.basis.base, readBase()) ||
          !preview.trajectoryOwner?.pinIds.some(isPinCurrent) ||
          (held.selection &&
            (!isSelected(state, held.selection) ||
              !isPinCurrent(held.selection.id))) ||
          state.sceneReview ||
          state.tool.activeTool !== null
        )
          clearPendingScenePreview({ revalidate: true });
      } else if (
        preview.before &&
        !isSelected(state, preview.before) &&
        !(beforePlacement && isSelected(state, beforePlacement))
      )
        publish(null);
      else if (
        state.sceneReview ||
        state.tool.activeTool !== null ||
        state.playback.playing ||
        state.camera.cameraMode !== "orbit"
      ) {
        drawn = undefined;
        if (preview.rendered)
          store.setState({
            pendingScenePreview: { ...preview, rendered: false },
          });
      }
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
    readCommentPreviewHit(
      presentation: ScenePresentation,
      placementId: string,
    ): CommentPreviewHit | undefined {
      const frame = currentCommentFrame();
      if (frame?.presentation !== presentation || frame.suspendedHit) return;
      const surface = presentation.commentSurfaces?.get(placementId);
      if (!surface) return;
      const hit = { presentation, placementId, surface };
      commentHits.set(hit, frame);
      return hit;
    },
    isCommentPreviewHitCurrent,
    recordPendingSceneFrame(
      presentation: ScenePresentation,
      assetsReady: boolean,
      trajectory: SceneApplyHandoff["heldTrajectory"],
      rendererCurrent?: () => boolean,
    ) {
      const state = store.getState();
      const preview = state.pendingScenePreview;
      if (presentation === currentCommentPlacementPresentation()) {
        const previous = currentCommentFrame();
        const sameRenderer =
          previous && previous.rendererCurrent === rendererCurrent;
        // Returning from canonical capture can take several draws to restore
        // the exact preview. None of those partial draws admits a comment.
        if (!assetsReady) {
          if (!sameRenderer || !previous.suspendedHit) commentFrame = undefined;
        } else if (!sameRenderer || previous.suspendedHit) {
          commentFrame = {
            presentation,
            cameraMode: state.camera.cameraMode,
            rendererCurrent,
            trajectory,
          };
          if (sameRenderer && previous.suspendedHit)
            commentHits.set(previous.suspendedHit, commentFrame);
        } else previous.trajectory = trajectory;
      }
      if (
        !current() ||
        preview?.presentation !== presentation ||
        state.sceneReview ||
        state.sceneApplyHandoff ||
        state.tool.activeTool !== null ||
        state.playback.playing ||
        state.camera.cameraMode !== "orbit"
      )
        return;
      if (
        drawn?.presentation !== presentation ||
        drawn.trajectory !== trajectory
      )
        drawn = { presentation, trajectory };
      if (!assetsReady || preview.before || preview.rendered) return;
      store.setState({ pendingScenePreview: { ...preview, rendered: true } });
    },
    suspendPendingSceneFrameForCapture(presentation: ScenePresentation) {
      const frame = currentCommentFrame();
      if (frame?.presentation === presentation && !frame.suspendedHit) {
        const state = store.getState();
        // Only the hit already owned by the open composer may survive. A
        // hover, queued placement gesture, or canonical pick cannot inherit it.
        const draft = [
          readDesktopCommentSelection(state),
          state.mobilePointSelection,
        ].find(
          (selection) =>
            selection?.kind === "surface" &&
            selection.hit.preview &&
            commentHits.get(selection.hit.preview) === frame,
        );
        if (draft?.kind === "surface" && draft.hit.preview)
          frame.suspendedHit = draft.hit.preview;
        else commentFrame = undefined;
      }
      invalidatePendingSceneDraw(presentation);
    },
    invalidatePendingSceneFrame(
      presentation: ScenePresentation,
      stage?: "initial-asset-load",
    ) {
      if (
        commentAfter?.presentation === presentation &&
        !stage &&
        !store.getState().heldCommentAfterCameraOnly
      )
        dropCommentAfter();
      if (
        commentFrame?.presentation === presentation &&
        !(stage === "initial-asset-load" && commentFrame.suspendedHit)
      )
        commentFrame = undefined;
      invalidatePendingSceneDraw(presentation);
    },
    publicSceneAssetAuthorization(
      presentation: ScenePresentation,
      url: string,
    ) {
      const file = publicPresentations.get(presentation)?.get(url);
      if (file) return publicOwner?.files.authorization(file);
    },
    readPendingSceneAsset(
      presentation: ScenePresentation,
      url: string,
      signal: AbortSignal,
    ) {
      const file = publicPresentations.get(presentation)?.get(url);
      if (!file) return;
      if (
        !publicOwner ||
        current()?.access !== publicOwner.access ||
        store.getState().pendingScenePreview?.presentation !== presentation
      )
        return {
          promise: Promise.reject<Blob>(
            new Error("Public preview is no longer current."),
          ),
          signal,
          ready() {},
        };
      return publicOwner.files.acquire(file, signal);
    },
    failPendingSceneAsset(
      presentation: ScenePresentation,
      object: SceneObject,
    ) {
      const draft = current();
      const preview = store.getState().pendingScenePreview;
      if (
        !draft ||
        preview?.presentation !== presentation ||
        (!presentation.recreatedIds?.has(object.id) &&
          draft.base.objects.some((saved) => isSavedFile(saved, object)))
      )
        return;
      const file = fileFor(draft.assets, object);
      if (!file) return;
      if ("preview_assets" in draft.discovery) {
        if (!object.download_url || file.download_url !== object.download_url)
          return;
        const publicFile = publicPresentations
          .get(presentation)
          ?.get(object.download_url);
        if (!publicFile || publicOwner?.access !== draft.access) return;
        publicOwner.files.fail(publicFile);
        providePendingScenePreview(
          draft.base,
          draft.discovery,
          draft.assets,
          draft.access,
        );
        return;
      }
      providePendingScenePreview(
        draft.base,
        draft.discovery,
        draft.assets,
        draft.access,
        // Record the URL that failed, not metadata received while it was loading.
        [...draft.failedAssets, object],
      );
    },
    getPendingReviewedPair,
  };
}
