"use client";
import { Slot } from "@camera-path/slots";

import { FrameTrajectoryContext } from "@camera-path/api/resources/use-displayed-trajectory";
import { useEditorActions } from "@camera-path/actions";
import { useEditorTool, useProjectId } from "@camera-path/store";
import { useSceneReview } from "@camera-path/store/use-scene-review";
import { usePendingScenePreview } from "@camera-path/store/use-pending-scene-preview";
import { useSceneApplyHandoff } from "@camera-path/store/use-scene-apply-handoff";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import {
  SceneSurfaceProvider,
  type SceneSurfaceBackground,
  type SceneSurfaceReady,
} from "@camera-path/scene-runtime/surface";
import { SceneServicesProvider } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { type ViewportTimelineSource } from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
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
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { frameSurface } from "./frame-surface";
import { SceneHoverEffect } from "./scene-hover-effect";
import { SceneSelectEffect } from "./scene-select-effect";
import { useSceneReviewLifetime } from "./use-scene-review-lifetime";
import { areSceneAssetsReady } from "./are-scene-assets-ready";
import { useCanonicalViewportFrame } from "./use-canonical-viewport-frame";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useProjectModelSources } from "./use-project-model-sources";
import { useSceneSuccessorReadiness } from "./use-scene-successor-readiness";
import { useSceneRenderBackend } from "./use-scene-render-backend";
import { useSceneTimelineOwner } from "./use-scene-timeline-owner";
import { SceneViewportCapture } from "./scene-viewport-capture";
import { SceneDefaultLighting } from "./scene-default-lighting";
import { createScenePresentationAuthority } from "./create-scene-presentation-authority";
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
  const { orbitCamera, frameCapture } = useViewportServices();
  const store = useEditorStoreApi();
  const projectId = useProjectId();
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
    invalidateSceneReviewFrame,
    suspendPendingSceneFrameForCapture,
    setSceneReviewNotice,
    publicSceneAssetAuthorization,
    readPendingSceneAsset,
    failPendingSceneAsset,
    failSceneApplyAsset,
    readPendingSceneRenderObjects,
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
    successorVisibilitySource,
    malformedSuccessorVisibility,
    stagedVisibility,
    successorPanorama,
    successorAssetsReady,
    sampleStagedVisibility,
    showingSuccessor,
    setTakeover,
  } = useSceneSuccessorReadiness({
    projectId,
    successor,
    canonicalBase,
    canonicalEtag,
    canonicalObjects,
    replacementObjects,
    authoritativeTrajectory,
    assetBounds,
    panoramas,
    successorCurrent,
  });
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
  const { backend, bounds, reportBounds, requestDepth, radius } =
    useSceneRenderBackend(frameBackground, depthSupported);
  const [drawnVisibility, setDrawnVisibility] = useState<{
    presentation: ScenePresentation;
    source: ViewportTimelineSource;
  }>();
  // The pending geometry can reparent or remove a saved target, but cannot
  // replace the visibility payload with the camera proposal's stored copy.
  // Keep the pairing stable through ordinary pose/store updates.
  const timelineBounds = presented ? assetBounds.get(presented) : bounds;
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
          bounds: timelineBounds,
        })
      : undefined;
  }, [
    review,
    renderObjects,
    visibilityBase,
    visibilityTrajectory,
    timelineBounds,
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

  const {
    ownsPresentation,
    ownsSuccessorCandidate,
    ownsSuccessor,
    readPublishedSuccessor,
    observePublishedModelRetirement,
    canRecoverSuccessorModel,
  } = createScenePresentationAuthority({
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
  });
  const {
    timelineOwner,
    timelineEnabled,
    canonicalVisibilityMayAffectCapture,
  } = useSceneTimelineOwner(
    backend,
    visibilitySource,
    savedTrajectory.data?.data,
  );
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
          <SceneViewportCapture
            frame={{
              background,
              colorOverride,
              appearance,
              frameTrajectory,
              after,
              presented,
              capture,
              heldBridge,
              heldDisplay,
              review,
              pending,
              handoff,
              holding,
              exactNormalAfter,
              panorama,
              panoramas,
            }}
            admission={{
              canEdit,
              mobile,
              canonicalBase,
              pixelRequest,
              comparisonCaptureReady,
              assetsReady,
              ownsPresentation,
              evidenceCurrent,
              presentedAssetsReady,
            }}
            timelineState={{
              timelineEnabled,
              timelineOwner,
              visibilitySource,
              canonicalVisibilityMayAffectCapture,
              drawnVisibility,
              setDrawnVisibility,
            }}
            successorFrame={{
              showingSuccessor,
              successor,
              successorCurrent,
              ownsSuccessor,
              successorAssetsReady,
              sampleStagedVisibility,
              successorPanorama,
              setTakeover,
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
          <SceneDefaultLighting
            dark={dark}
            renderObjects={renderObjects}
            visibilitySource={visibilitySource}
          />
        </TrajectoryPoseProvider>
      </SceneServicesProvider>
    </SceneSurfaceProvider>
  );
}
