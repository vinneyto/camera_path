"use client";
import { Slot } from "@camera-path/slots";

import { FrameTrajectoryContext } from "@camera-path/api/resources/use-displayed-trajectory";
import { useEditorActions } from "@camera-path/actions";
import {
  useEditorTool,
  useProjectId,
  useUserSettings,
} from "@camera-path/store";
import { useSceneReview } from "@camera-path/store/use-scene-review";
import { usePendingScenePreview } from "@camera-path/store/use-pending-scene-preview";
import { useSceneApplyHandoff } from "@camera-path/store/use-scene-apply-handoff";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import {
  SceneSurfaceProvider,
  useGaussianRenderingBackend,
  type SceneSurfaceBackground,
  type SceneSurfaceReady,
} from "@camera-path/scene-runtime/surface";
import { DEPTH_OF_FIELD_AUTOFOCUS_LAYER } from "@camera-path/render-pipeline";
import { SceneServicesProvider } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { SceneFrameCapture } from "@camera-path/scene-runtime/viewport/scene-frame-capture";
import {
  ViewportTimelineFrame,
  type ViewportTimelineSource,
} from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import { resolveViewportTimelineVisibility } from "@camera-path/scene-runtime/viewport/resolve-viewport-timeline-visibility";
import { composeTimelinePresentation } from "@camera-path/trajectory-math";
import { getTimelineTrackPresence } from "@camera-path/trajectory-math/lib/get-timeline-track-presence";
import { evaluateTimelineVisibility } from "@camera-path/trajectory-math/lib/evaluate-timeline-visibility";
import { readViewportTimelineVisibility } from "./read-viewport-timeline-visibility";
import { readScenePanorama } from "@camera-path/scene-runtime/viewport/read-scene-panorama";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { TrajectoryPoseProvider } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { useCameraState } from "@camera-path/store";
import type { Anchor, Vec3 } from "@camera-path/types/project";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { ProjectedCompiledTrajectory } from "@camera-path/types/api";
import { useThree } from "@react-three/fiber";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { frameSurface } from "./frame-surface";
import { SceneHoverEffect } from "./scene-hover-effect";
import { SceneSelectEffect } from "./scene-select-effect";
import { SCENE_DIRECTIONAL_LIGHT_POSITION } from "../constants";
import { selectSceneLighting } from "../selectors/select-scene-lighting";
import { useSceneReviewLifetime } from "./use-scene-review-lifetime";
import { areSceneAssetsReady } from "./are-scene-assets-ready";
import { useCanonicalViewportFrame } from "./use-canonical-viewport-frame";
import { readCommentFrameScope } from "./read-comment-frame-scope";
import { readOrdinaryCommentScope } from "./read-ordinary-comment-scope";
import { hasOrdinaryCommentSurface } from "./has-ordinary-comment-surface";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useProjectModelSources } from "./use-project-model-sources";
import { TimelineDefaultLights } from "@camera-path/scene-runtime/viewport/timeline-default-lights";
import { hasVisibleSceneLights } from "@camera-path/types/has-visible-scene-lights";
const PICK_LAYERS = [DEPTH_OF_FIELD_AUTOFOCUS_LAYER] as const;
const EMPTY_BOUNDS = {};
export function SceneContents({
  background,
  dark,
  bottomInset = 0,
  depthSupported = false,
}: {
  background: SceneSurfaceBackground;
  dark: boolean;
  bottomInset?: number;
  depthSupported?: boolean;
}) {
  const camera = useThree((s) => s.camera);
  const scene = useThree((s) => s.scene);
  const invalidate = useThree((s) => s.invalidate);
  const { orbitCamera, frameCapture, setMessage, setTimelineCommentOffsets } =
    useViewportServices();
  const store = useEditorStoreApi();
  const projectId = useProjectId();
  const lighting = selectSceneLighting(dark);
  const modelSources = useProjectModelSources(projectId);
  const ownedReview = useSceneReview();
  const pending = usePendingScenePreview();
  const heldCommentAfter = useSyncExternalStore(
    store.subscribe,
    () => store.getState().heldCommentAfter,
    () => null,
  );
  const heldCommentAfterTrajectory = useSyncExternalStore(
    store.subscribe,
    () => store.getState().heldCommentAfterTrajectory,
    () => null,
  );
  const heldCommentAfterCameraOnly = useSyncExternalStore(
    store.subscribe,
    () => store.getState().heldCommentAfterCameraOnly,
    () => false,
  );
  const ownedHandoff = useSceneApplyHandoff();
  const { activeTool } = useEditorTool();
  const pixelRequest = useSyncExternalStore(
    frameCapture.observePixelRequest,
    frameCapture.readPixelRequest,
    () => undefined,
  );
  const commentPresentation = pixelRequest?.comment?.presentation;
  const { canEdit, userId, loading } = useAuth();
  const mobile = useMobileScene();
  const review = canEdit ? ownedReview : null;
  const handoff = canEdit ? ownedHandoff : null;
  const interactive = useCameraState().cameraMode === "orbit";
  const {
    sceneObjects,
    canonicalBase,
    savedAppearance,
    savedTrajectory,
    capture,
    successorCurrent,
    evidenceCurrent,
    captureHasCamera,
    authoritativeTrajectory,
    lastPairedTrajectory,
    authoritativeAnchors,
    authoritativeLidar,
  } = useCanonicalViewportFrame({
    pixelRequest,
    handoff,
    pending,
    review,
    orbit: interactive,
  });
  const {
    recordSceneReviewFrame,
    invalidateSceneReviewFrame,
    suspendPendingSceneFrameForCapture,
    setSceneReviewNotice,
    publicSceneAssetAuthorization,
    readPendingSceneAsset,
    failPendingSceneAsset,
    failSceneApplyAsset,
    readPendingSceneRenderObjects,
    completeSceneApplyHandoff,
  } = useEditorActions();
  const canShowPending =
    !review &&
    (!activeTool || activeTool === "comment") &&
    !capture &&
    !!pending;
  // An explicit Before still needs a frame receipt to hold this side at Apply,
  // even when excluding the only draft leaves the canonical scene unchanged.
  const normalPreview =
    canShowPending &&
    (pending.presentation === commentPresentation ||
      pending.before ||
      pending.presentation.trajectory ||
      pending.presentation.draftAnchors?.length ||
      pending.pipelines?.size ||
      pending.presentation.objects !== sceneObjects.data?.data)
      ? pending.presentation
      : undefined;
  const successor = handoff?.successor;
  const heldBridge =
    !normalPreview &&
    !handoff &&
    !review &&
    !capture &&
    !pixelRequest &&
    canEdit
      ? heldCommentAfter
      : null;
  const heldDisplay = heldCommentAfterCameraOnly ? null : heldBridge;
  const canonicalObjects = sceneObjects.data?.data;
  const canonicalEtag = sceneObjects.data?.headers.get("ETag");
  // Sample saved leases when their query changes, without minting a new
  // presentation. Proposal-only leases are sampled on entry/restoration.
  const replacement = successor ?? normalPreview;
  const replacementObjects = useMemo(
    () =>
      replacement && readPendingSceneRenderObjects(replacement, canonicalBase),
    [replacement, readPendingSceneRenderObjects, canonicalBase],
  );
  // The held display and the hidden incoming owners have distinct receipts.
  const [assetBounds, setAssetBounds] = useState(
    new Map<ScenePresentation, Record<string, SceneSurfaceReady["bounds"]>>(),
  );
  const [panoramas, setPanoramas] = useState(
    new Map<ScenePresentation, { owner: string }>(),
  );
  const {
    source: successorVisibilitySource,
    malformed: malformedSuccessorVisibility,
  } = useMemo(() => {
    let malformed = false;
    const source =
      successor && canonicalBase?.etag === canonicalEtag
        ? readViewportTimelineVisibility({
            projectId,
            etag: canonicalEtag,
            saved: canonicalBase?.objects,
            displayed: replacementObjects,
            presentation: successor,
            trajectory: authoritativeTrajectory,
            onMalformed: () => {
              malformed = true;
            },
          })
        : undefined;
    return { source, malformed };
  }, [
    authoritativeTrajectory,
    canonicalBase,
    canonicalEtag,
    projectId,
    replacementObjects,
    successor,
  ]);
  const tracksStagedVisibility = !!successorVisibilitySource;
  // Only a staged timeline candidate needs React to follow seeks. The drawn
  // side still reads the clock directly at native submission.
  const subscribeStagedElapsed = useCallback(
    (notify: () => void) =>
      tracksStagedVisibility ? store.subscribe(notify) : () => {},
    [store, tracksStagedVisibility],
  );
  const stagedElapsed = useSyncExternalStore(
    subscribeStagedElapsed,
    () => (tracksStagedVisibility ? store.getState().playback.elapsed : 0),
    () => 0,
  );
  function sampleStagedVisibility(elapsedSeconds: number) {
    if (!successorVisibilitySource) return;
    return resolveViewportTimelineVisibility(
      successorVisibilitySource.objects,
      composeTimelinePresentation(
        evaluateTimelineVisibility(successorVisibilitySource, elapsedSeconds) ??
          [],
      ),
    );
  }
  function readSuccessorPanorama(visibility?: ReadonlyMap<string, boolean>) {
    return successor
      ? readScenePanorama(
          replacementObjects,
          successor,
          canonicalObjects,
          undefined,
          visibility,
        )
      : undefined;
  }
  const stagedVisibility = sampleStagedVisibility(stagedElapsed);
  const successorPanorama = readSuccessorPanorama(stagedVisibility);
  function successorAssetsReady(visibility?: ReadonlyMap<string, boolean>) {
    const required = readSuccessorPanorama(visibility);
    return (
      !!successor &&
      areSceneAssetsReady(
        successor,
        assetBounds.get(successor) ?? EMPTY_BOUNDS,
        !!required &&
          required.owner === successorPanorama?.owner &&
          panoramas.get(successor)?.owner === required.owner,
        visibility,
      )
    );
  }
  const successorReady =
    successorCurrent && successorAssetsReady(stagedVisibility);
  useLayoutEffect(() => {
    if (successorReady) invalidate();
  }, [invalidate, successor, successorReady]);
  const [takeover, setTakeover] = useState<{
    successor: ScenePresentation;
    panoramaOwner?: string;
  }>();
  if (takeover && takeover.successor !== successor) setTakeover(undefined);
  const showingSuccessor =
    successorReady &&
    takeover?.successor === successor &&
    takeover?.panoramaOwner === successorPanorama?.owner;
  const virtual = showingSuccessor
    ? successor
    : (handoff?.held ?? normalPreview ?? heldDisplay ?? undefined);
  const after = review?.after ?? virtual;
  const applyHeld = handoff?.held;
  const heldObjects = useMemo(
    () => applyHeld && readPendingSceneRenderObjects(applyHeld),
    [applyHeld, readPendingSceneRenderObjects],
  );
  const virtualObjects =
    heldDisplay && virtual === heldDisplay
      ? readPendingSceneRenderObjects(heldDisplay, undefined, canonicalObjects)
      : virtual === replacement
        ? replacementObjects
        : heldObjects;
  const renderObjects =
    virtualObjects ??
    after?.objects ??
    review?.snapshot?.base.objects ??
    capture?.objects ??
    sceneObjects.data?.data;
  const presented = after ?? capture;
  const publishedApply = pending?.publishedApply;
  const publishingCurrent =
    !!publishedApply &&
    canEdit &&
    !handoff &&
    !review &&
    !capture &&
    canonicalEtag === pending?.etag &&
    (!after || after === publishedApply.successor);
  const holding = !!handoff && !showingSuccessor;
  const displayEtag = holding
    ? handoff.base.etag
    : (review?.snapshot?.base.etag ??
      (normalPreview && after === normalPreview
        ? pending?.etag
        : canonicalEtag));
  const visibilityBase = holding ? handoff.base : canonicalBase;
  const visibilityTrajectory = holding
    ? lastPairedTrajectory
    : authoritativeTrajectory;
  const [drawnVisibility, setDrawnVisibility] = useState<{
    presentation: ScenePresentation;
    source: ViewportTimelineSource;
  }>();
  // The pending geometry can reparent or remove a saved target, but cannot
  // replace the visibility payload with the camera proposal's stored copy.
  // Keep the pairing stable through ordinary pose/store updates.
  const liveVisibilitySource = useMemo(() => {
    if (showingSuccessor) return successorVisibilitySource;
    return !heldDisplay && !review && visibilityBase?.etag === displayEtag
      ? readViewportTimelineVisibility({
          projectId,
          etag: displayEtag,
          saved: visibilityBase?.objects,
          displayed: renderObjects,
          presentation: presented,
          trajectory: visibilityTrajectory,
        })
      : undefined;
  }, [
    review,
    renderObjects,
    visibilityBase,
    visibilityTrajectory,
    displayEtag,
    projectId,
    presented,
    heldDisplay,
    showingSuccessor,
    successorVisibilitySource,
  ]);
  // A reply may advance one cached query before the others. Do not apply a
  // new revision's visibility or live clock to the old, display-only graph.
  const visibilitySource = heldDisplay
    ? drawnVisibility?.presentation === heldDisplay
      ? drawnVisibility.source
      : undefined
    : liveVisibilitySource;
  const appearance = presented
    ? presented.appearance
    : review?.snapshot
      ? review.snapshot.base.appearance
      : savedAppearance;
  const colorOverride = appearance?.background?.[dark ? "dark" : "light"];
  // Spark clears to this sRGB solid; WebGPU leaves the fallback under the
  // composite. Neither needs to change the scene, skybox or tone mapping.
  const frameBackground: SceneSurfaceBackground = colorOverride
    ? [
        parseInt(colorOverride.slice(1, 3), 16) / 255,
        parseInt(colorOverride.slice(3, 5), 16) / 255,
        parseInt(colorOverride.slice(5, 7), 16) / 255,
        1,
      ]
    : background;
  // Use the same committed presentation for the graph, line and camera pose.
  // The held store overlay is intentionally not advanced until the frame ack.
  const exactNormalAfter =
    canEdit && normalPreview && after === normalPreview && !pending?.before;
  const selectedTrajectory = (
    heldBridge
      ? (heldCommentAfterTrajectory ?? undefined)
      : handoff && !showingSuccessor
        ? (handoff.heldTrajectory ?? undefined)
        : (after?.trajectory ??
          (showingSuccessor || capture
            ? authoritativeTrajectory
            : exactNormalAfter
              ? (pending?.pairedCommentCamera ??
                (pending?.etag === canonicalBase?.etag
                  ? authoritativeTrajectory
                  : undefined))
              : savedTrajectory.data?.data))
  ) as
    | (CompiledTrajectory & Pick<ProjectedCompiledTrajectory, "lidar_timeline">)
    | undefined;
  // A remaining peer's exact projection still wins. Otherwise the granular
  // successor uses the very envelope checked at submission, including a null
  // keyframe. Ordinary, capture and legacy frames keep their query fallback.
  const successorLidar = showingSuccessor && authoritativeLidar?.data;
  const frameTrajectory = useMemo(
    () =>
      successorLidar && selectedTrajectory && !selectedTrajectory.lidar_timeline
        ? { ...selectedTrajectory, lidar_timeline: successorLidar }
        : selectedTrajectory,
    [selectedTrajectory, successorLidar],
  );
  const frameReadOnly = !!(
    heldBridge ||
    after?.trajectory ||
    handoff ||
    pixelRequest
  );
  const panorama = showingSuccessor
    ? successorPanorama
    : readScenePanorama(
        renderObjects,
        presented,
        (
          review?.snapshot?.base ??
          (showingSuccessor ? undefined : handoff?.base)
        )?.objects ?? canonicalObjects,
        visibilitySource?.tracks.find(({ target }) => target.kind === "skybox")
          ?.target.id,
      );
  const hasCustomLighting = hasVisibleSceneLights(renderObjects);
  const { gaussianDpr } = useUserSettings();
  useSceneReviewLifetime(canEdit, userId, loading, depthSupported);
  useLayoutEffect(() => {
    function suspendForCapture() {
      if (!frameCapture.readPixelRequest()) return;
      const current = store.getState().pendingScenePreview?.presentation;
      if (current) suspendPendingSceneFrameForCapture(current);
    }
    // The pixel request starts synchronously, before React swaps the graph.
    const unsubscribe = frameCapture.observePixelRequest(suspendForCapture);
    suspendForCapture();
    return unsubscribe;
  }, [frameCapture, store, suspendPendingSceneFrameForCapture]);
  const [orbitTarget, setOrbitTarget] = useState<Vec3>([0, 0, 0]);
  const [bounds, setBounds] = useState<
    Record<string, SceneSurfaceReady["bounds"]>
  >({});
  if (
    [...assetBounds.keys()].some(
      (stamp) => stamp !== presented && stamp !== successor,
    )
  )
    setAssetBounds(
      new Map(
        [...assetBounds].filter(
          ([stamp]) => stamp === presented || stamp === successor,
        ),
      ),
    );
  const presentedBounds = presented
    ? (assetBounds.get(presented) ?? EMPTY_BOUNDS)
    : EMPTY_BOUNDS;
  function presentedAssetsReady(visibility?: ReadonlyMap<string, boolean>) {
    return (
      !!presented &&
      areSceneAssetsReady(
        presented,
        presentedBounds,
        !!panorama && panoramas.get(presented)?.owner === panorama.owner,
        visibility,
      )
    );
  }
  // Queued pixels keep their existing capture policy. Authoritative timeline
  // receipts below use the effective visibility of the completed submission.
  const assetsReady = !!pixelRequest && presentedAssetsReady();
  const comparisonCaptureReady =
    !!commentPresentation &&
    after === commentPresentation &&
    !handoff &&
    !review &&
    !!canonicalBase &&
    (!captureHasCamera ||
      (!!authoritativeTrajectory &&
        frameTrajectory === authoritativeTrajectory));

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
  const [depthRequests, setDepthRequests] = useState<Record<string, boolean>>(
    {},
  );
  // Services are imperative registrations: stable identity prevents teardown on frame updates.
  const [reportBounds] = useState(
    () => (id: string, value: SceneSurfaceReady["bounds"] | null) =>
      setBounds((previous) => {
        const next = { ...previous };
        if (value) next[id] = value;
        else delete next[id];
        return next;
      }),
  );
  const [requestDepth] = useState(
    () => (id: string, enabled: boolean) =>
      setDepthRequests((previous) =>
        previous[id] === enabled ? previous : { ...previous, [id]: enabled },
      ),
  );
  const backend = useGaussianRenderingBackend(
    frameBackground,
    gaussianDpr,
    depthSupported && Object.values(depthRequests).some(Boolean),
    PICK_LAYERS,
  );
  const timelineOwner = useMemo(
    () => new ViewportTimelineFrame(scene, backend, setTimelineCommentOffsets),
    [scene, backend, setTimelineCommentOffsets],
  );
  const [timelineEnabled, setTimelineEnabled] = useState(!!visibilitySource);
  // Retain the submitter after disable/removal until it can restore authored
  // pixels and ordinary picking together, even across a pending Spark sort.
  if (visibilitySource && !timelineEnabled) setTimelineEnabled(true);
  const canonicalVisibilityMayAffectCapture =
    savedTrajectory.data?.data.timeline?.visibility_tracks?.some(
      (track) => track.enabled !== false && track.keys.length > 0,
    ) === true ||
    savedTrajectory.data?.data.timeline?.drop_in_tracks?.some(
      (track) => track.enabled !== false,
    ) === true ||
    savedTrajectory.data?.data.timeline?.fade_in_tracks?.some(
      (track) => track.enabled !== false,
    ) === true;
  const radius = Object.values(bounds).length
    ? Math.max(...Object.values(bounds).map((b) => b.radius))
    : null;
  return (
    <SceneSurfaceProvider backend={backend} modelSources={modelSources}>
      <SceneServicesProvider
        value={{
          backend,
          dark,
          interactive: interactive && !heldDisplay,
          canEdit: canEdit && !review && !heldDisplay,
          bottomInset,
          depthSupported,
          radius,
          surfaceBounds: bounds,
          renderObjects,
          timelineVisibility: timelineEnabled ? timelineOwner : undefined,
          timelineLightIds: new Set(
            visibilitySource?.tracks
              .filter(({ target }) => target.kind === "light")
              .map(({ target }) => target.id),
          ),
          panorama,
          reviewAfter: after,
          capturePresentation: capture,
          publishedApply: publishingCurrent
            ? {
                ...publishedApply,
                observeRetirement: (retire) =>
                  frameCapture.observeRendererSession(() => {
                    if (!publishedApply.rendererCurrent()) retire();
                  }),
                canTransfer: () => {
                  const live = store.getState();
                  return (
                    !!modelSources &&
                    !modelSources.signal.aborted &&
                    !live.sceneApplyHandoff &&
                    live.pendingScenePreview?.publishedApply === publishedApply
                  );
                },
              }
            : undefined,
          applyHandoff: handoff
            ? {
                heldBase: showingSuccessor ? undefined : handoff.base,
                heldAnchorOverlay: handoff.heldAnchors
                  ? {
                      items: handoff.heldAnchors,
                      etag: handoff.base.etag,
                      draftAnchors: handoff.held.draftAnchors,
                    }
                  : undefined,
                successorAnchors:
                  showingSuccessor && authoritativeAnchors && canonicalEtag
                    ? {
                        items: authoritativeAnchors.data as Anchor[],
                        etag: canonicalEtag,
                      }
                    : undefined,
                successor,
                successorObjects: successor && replacementObjects,
                successorVisibility: stagedVisibility,
                canReportSuccessorModels:
                  successor && (() => ownsSuccessorCandidate(successor)),
                canFinishPublishedModels: () =>
                  readPublishedSuccessor()?.rendererCurrent() === true,
                observePublishedModelRetirement,
                canRecoverSuccessorModel,
                successorPanorama,
                assetRetry: handoff.assetRetry,
              }
            : undefined,
          renderedSurfaceBounds: after ? presentedBounds : bounds,
          publicAssetAuthorization:
            normalPreview && after === normalPreview
              ? (url) => publicSceneAssetAuthorization(normalPreview, url)
              : undefined,
          readPublicAsset:
            normalPreview && after === normalPreview
              ? (url, signal) =>
                  readPendingSceneAsset(normalPreview, url, signal)
              : undefined,
          // Include canonical Before; keep Apply and capture on their normal receipts.
          meshBoundsBeforeFrame:
            !!heldDisplay ||
            (canShowPending &&
              !handoff &&
              (!!normalPreview || !!pending.before)),
          reportPresentationBounds: (stamp, id, value, failure) => {
            if (!ownsPresentation(stamp)) return;
            // A returning owner must report fresh bounds. Its initial load is
            // not a loss of readiness in an already presented frame.
            if (!value && stamp === after)
              invalidateSceneReviewFrame(
                stamp,
                failure || assetBounds.get(stamp)?.[id]
                  ? undefined
                  : "initial-asset-load",
              );
            setAssetBounds((previous) => {
              const prior = previous.get(stamp);
              if (!value && !prior?.[id]) return previous;
              const values = { ...prior };
              if (value) values[id] = value;
              else delete values[id];
              return new Map(previous).set(stamp, values);
            });
          },
          failReview: (stamp, error, object) => {
            const state = store.getState();
            if (
              object &&
              state.sceneApplyHandoff?.successor === stamp &&
              failSceneApplyAsset(stamp, object)
            )
              return;
            const active = state.sceneReview?.after;
            if (stamp === after && ownsPresentation(stamp))
              invalidateSceneReviewFrame(stamp);
            if (active && active === stamp)
              setSceneReviewNotice(active.intent, error.message);
            else if (object) failPendingSceneAsset(stamp, object);
          },
          reportPresentationPanorama: (stamp, owner) => {
            if (!ownsPresentation(stamp)) return;
            const current = stamp === successor ? successorPanorama : panorama;
            if (owner !== current?.owner) return;
            const receipt = { owner };
            setPanoramas((previous) => new Map(previous).set(stamp, receipt));
            return () =>
              setPanoramas((previous) => {
                if (previous.get(stamp) !== receipt) return previous;
                const next = new Map(previous);
                next.delete(stamp);
                return next;
              });
          },
          orbitTarget,
          setOrbitTarget,
          reportBounds,
          requestDepth,
          frame: (bounds) => {
            // Like starting an orbit gesture, an explicit programmatic pose
            // takes precedence over late arrival of initial asset bounds.
            if (!orbitCamera.manuallyPositioned)
              frameSurface(camera, bounds, setOrbitTarget);
          },
        }}
      >
        <TrajectoryPoseProvider trajectory={frameTrajectory ?? null}>
          <SceneFrameCapture
            readCommentElapsed={() => {
              const { playback } = store.getState();
              return getTimelineTrackPresence(frameTrajectory ?? undefined)
                .hasTracks &&
                !playback.playing &&
                !heldDisplay &&
                !heldBridge
                ? playback.elapsed
                : undefined;
            }}
            webGlFxaa
            canonicalVisibilityMayAffectCapture={
              canonicalVisibilityMayAffectCapture
            }
            timeline={
              timelineEnabled
                ? {
                    owner: timelineOwner,
                    source: visibilitySource,
                    retainPresentedVisibility: !!heldDisplay,
                    canSubmit: (visibility) => {
                      const live = store.getState();
                      if (holding)
                        return live.sceneApplyHandoff?.held === presented;
                      if (heldDisplay)
                        return (
                          live.heldCommentAfter === heldDisplay &&
                          !live.heldCommentAfterCameraOnly &&
                          !live.pendingScenePreview &&
                          !live.sceneApplyHandoff &&
                          !live.sceneReview &&
                          !frameCapture.readPixelRequest()
                        );
                      if (
                        presented &&
                        panorama &&
                        visibility?.get(panorama.object.id) === true &&
                        panoramas.get(presented)?.owner !== panorama.owner
                      )
                        return false;
                      return (
                        evidenceCurrent() &&
                        (!presented || ownsPresentation(presented))
                      );
                    },
                    capturePickAuthority: () => {
                      const { commentSurfaceEpoch } = store.getState();
                      return () => {
                        const live = store.getState();
                        return (
                          !heldBridge &&
                          !live.heldCommentAfter &&
                          live.commentSurfaceEpoch === commentSurfaceEpoch
                        );
                      };
                    },
                    readElapsedSeconds: () => store.getState().playback.elapsed,
                    report: (text) =>
                      setMessage(
                        "timeline.visibility",
                        text ? { text, error: true } : null,
                      ),
                  }
                : undefined
            }
            after={after}
            backgroundOverride={colorOverride ?? undefined}
            fallbackBackground={`rgb(${background
              .slice(0, 3)
              .map((value) => Math.round(value * 255))
              .join(" ")})`}
            vignette={appearance?.vignette}
            trajectory={frameTrajectory ?? null}
            // Stamp the sampled graph as read-only, even if the bridge ends
            // between frame admission and the completed native draw.
            readOnlyReview={!!review || !!heldBridge}
            captureOnly={!!capture}
            readCommentScope={(selection) =>
              canEdit
                ? readCommentFrameScope(store, projectId, selection)
                : undefined
            }
            readOrdinaryCommentScope={(selection) =>
              canEdit ? readOrdinaryCommentScope(store, selection) : undefined
            }
            canRetainOrdinaryPhoto={() =>
              canEdit && hasOrdinaryCommentSurface(store.getState(), mobile)
            }
            observeOrdinaryPhotoSurface={store.subscribe}
            canCopyAdmittedComparison={(side, visibility) =>
              !!side &&
              canEdit &&
              !review &&
              !handoff &&
              !heldBridge &&
              !store.getState().heldCommentAfter &&
              after === side &&
              presentedAssetsReady(visibility) &&
              !!canonicalBase &&
              ownsPresentation(side) &&
              evidenceCurrent()
            }
            pixelsReadyFor={
              pixelRequest &&
              presented &&
              (capture || comparisonCaptureReady) &&
              assetsReady
                ? { request: pixelRequest, presentation: presented }
                : undefined
            }
            canCopyPixels={({ request, presentation }, drawnTrajectory) =>
              request === pixelRequest &&
              assetsReady &&
              (!request.comment || canEdit) &&
              presentation === presented &&
              drawnTrajectory === (frameTrajectory ?? null) &&
              (capture
                ? ownsPresentation(capture)
                : comparisonCaptureReady &&
                  ownsPresentation(presentation) &&
                  evidenceCurrent())
            }
            canSubmitSuccessor={
              showingSuccessor && successor
                ? (visibility) =>
                    ownsSuccessor(successor) && successorAssetsReady(visibility)
                : undefined
            }
            readyHandoff={successorCurrent ? successor : undefined}
            onHandoffFrame={(stamp, displayed) => {
              if (!ownsSuccessor(stamp)) return;
              // Readiness on a held frame permits the swap. Only a completed
              // frame of the exact successor can restore write eligibility.
              if (displayed && showingSuccessor) {
                const rendererCurrent = frameCapture.capturePresentedRenderer();
                if (rendererCurrent)
                  completeSceneApplyHandoff(stamp, rendererCurrent);
              } else if (
                !showingSuccessor &&
                successorAssetsReady(
                  sampleStagedVisibility(store.getState().playback.elapsed),
                )
              )
                setTakeover({
                  successor: stamp,
                  panoramaOwner: successorPanorama?.owner,
                });
            }}
            onReducedFrame={(stamp) => {
              if (
                !handoff &&
                !heldBridge &&
                !store.getState().heldCommentAfter &&
                stamp === after &&
                ownsPresentation(stamp)
              )
                invalidateSceneReviewFrame(stamp);
            }}
            onReviewFrame={(
              stamp,
              trajectory,
              rendererCurrent,
              visibility,
              drawnSource,
            ) => {
              if (
                !pixelRequest &&
                !frameCapture.readPixelRequest() &&
                !handoff &&
                !heldBridge &&
                !store.getState().heldCommentAfter &&
                stamp === after &&
                ownsPresentation(stamp)
              ) {
                const ready = presentedAssetsReady(visibility);
                if (
                  exactNormalAfter &&
                  ready &&
                  drawnSource === visibilitySource &&
                  evidenceCurrent()
                ) {
                  if (drawnSource) {
                    if (
                      drawnVisibility?.presentation !== stamp ||
                      drawnVisibility.source !== drawnSource
                    )
                      setDrawnVisibility({
                        presentation: stamp,
                        source: drawnSource,
                      });
                  } else if (drawnVisibility) setDrawnVisibility(undefined);
                }
                if (visibility && !ready && pending?.rendered)
                  invalidateSceneReviewFrame(stamp);
                recordSceneReviewFrame(
                  stamp,
                  ready,
                  trajectory,
                  rendererCurrent,
                );
              }
            }}
          />
          <SceneHoverEffect />
          <SceneSelectEffect />
          <FrameTrajectoryContext.Provider
            value={{
              trajectory: frameTrajectory,
              readOnly: frameReadOnly,
              error: presented?.trajectory ? null : savedTrajectory.error,
            }}
          >
            <Slot name="project.scene" />
          </FrameTrajectoryContext.Provider>
          {visibilitySource?.tracks.some(
            ({ target }) => target.kind === "light",
          ) ? (
            <TimelineDefaultLights
              authoredVisible={!hasCustomLighting}
              lightIds={(renderObjects ?? [])
                .filter(({ light }) => light)
                .map(({ id }) => id)}
              ambient={lighting.ambient}
              directional={lighting.directional}
              direction={SCENE_DIRECTIONAL_LIGHT_POSITION}
            />
          ) : (
            !hasCustomLighting && (
              <>
                <ambientLight intensity={lighting.ambient} />
                {/* Legacy project meshes did not cast or receive shadows. */}
                <directionalLight
                  intensity={lighting.directional}
                  position={SCENE_DIRECTIONAL_LIGHT_POSITION}
                />
              </>
            )
          )}
        </TrajectoryPoseProvider>
      </SceneServicesProvider>
    </SceneSurfaceProvider>
  );
}
