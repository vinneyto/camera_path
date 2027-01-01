import type { Dispatch, SetStateAction } from "react";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { ProjectedCompiledTrajectory } from "@camera-path/types/api";
import { useEditorActions } from "@camera-path/actions";
import {
  getGetCompiledTrajectoryQueryKey,
  type GetCompiledTrajectoryQueryResult,
} from "@camera-path/api/client/generated/client";
import { useProjectId } from "@camera-path/store";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type {
  PendingScenePreview,
  SceneApplyHandoff,
  ScenePresentation,
  SceneReview,
  SceneReviewBase,
} from "@camera-path/store/editor-store";
import type { SceneSurfaceBackground } from "@camera-path/scene-runtime/surface";
import type { ScenePixelRequest } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import type { ScenePanorama } from "@camera-path/scene-runtime/viewport/read-scene-panorama";
import type {
  ViewportTimelineFrame,
  ViewportTimelineSource,
} from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import { SceneFrameCapture } from "@camera-path/scene-runtime/viewport/scene-frame-capture";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { getTimelineTrackPresence } from "@camera-path/trajectory-math/lib/get-timeline-track-presence";
import { useQueryClient } from "@tanstack/react-query";
import { readCommentFrameScope } from "./read-comment-frame-scope";
import { readOrdinaryCommentScope } from "./read-ordinary-comment-scope";
import { hasOrdinaryCommentSurface } from "./has-ordinary-comment-surface";
import type { useSceneSuccessorReadiness } from "./use-scene-successor-readiness";
import { useDesktopCommentCameraSource } from "./use-desktop-comment-camera-source";

type DrawnVisibility = {
  presentation: ScenePresentation;
  source: ViewportTimelineSource;
};
type Visibility = ReadonlyMap<string, boolean>;
type Ready = ReturnType<typeof useSceneSuccessorReadiness>;

interface Props {
  frame: {
    background: SceneSurfaceBackground;
    colorOverride?: string | null;
    appearance?: ScenePresentation["appearance"];
    frameTrajectory?: CompiledTrajectory &
      Pick<ProjectedCompiledTrajectory, "lidar_timeline">;
    after?: ScenePresentation;
    presented?: ScenePresentation;
    capture?: ScenePresentation;
    heldBridge: ScenePresentation | null;
    heldDisplay: ScenePresentation | null;
    review: SceneReview | null;
    pending: PendingScenePreview | null;
    handoff: SceneApplyHandoff | null;
    holding: boolean;
    exactNormalAfter?: boolean;
    panorama?: ScenePanorama;
    panoramas: ReadonlyMap<ScenePresentation, { owner: string }>;
  };
  admission: {
    canEdit: boolean;
    mobile: boolean;
    canonicalBase?: SceneReviewBase;
    pixelRequest?: ScenePixelRequest;
    comparisonCaptureReady: boolean;
    assetsReady: boolean;
    ownsPresentation: (stamp: ScenePresentation) => boolean;
    evidenceCurrent: () => boolean;
    presentedAssetsReady: (visibility?: Visibility) => boolean;
  };
  timelineState: {
    timelineEnabled: boolean;
    timelineOwner: ViewportTimelineFrame;
    visibilitySource?: ViewportTimelineSource;
    canonicalVisibilityMayAffectCapture: boolean;
    drawnVisibility?: DrawnVisibility;
    setDrawnVisibility: Dispatch<SetStateAction<DrawnVisibility | undefined>>;
  };
  successorFrame: Pick<
    Ready,
    | "showingSuccessor"
    | "successorAssetsReady"
    | "sampleStagedVisibility"
    | "successorPanorama"
    | "setTakeover"
  > & {
    successor?: ScenePresentation;
    successorCurrent: boolean;
    ownsSuccessor: (stamp: ScenePresentation) => boolean;
  };
}

/** Host-side admission and native-frame evidence; never infer readiness from React render. */
export function SceneViewportCapture({
  frame,
  admission,
  timelineState,
  successorFrame,
}: Props) {
  const {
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
  } = frame;
  const {
    canEdit,
    mobile,
    canonicalBase,
    pixelRequest,
    comparisonCaptureReady,
    assetsReady,
    ownsPresentation,
    evidenceCurrent,
    presentedAssetsReady,
  } = admission;
  const {
    timelineEnabled,
    timelineOwner,
    visibilitySource,
    canonicalVisibilityMayAffectCapture,
    drawnVisibility,
    setDrawnVisibility,
  } = timelineState;
  const {
    showingSuccessor,
    successor,
    successorCurrent,
    ownsSuccessor,
    successorAssetsReady,
    sampleStagedVisibility,
    successorPanorama,
    setTakeover,
  } = successorFrame;
  const store = useEditorStoreApi();
  const client = useQueryClient();
  const projectId = useProjectId();
  const { frameCapture, setMessage } = useViewportServices();
  const readDesktopCommentCamera = useDesktopCommentCameraSource({
    enabled: !mobile && canEdit,
    trajectory: frameTrajectory,
    etag: canonicalBase?.etag,
    after,
    pending,
  });
  const {
    completeSceneApplyHandoff,
    recordSceneReviewFrame,
    invalidateSceneReviewFrame,
    getTouchScrollEpoch,
  } = useEditorActions();
  return (
    <SceneFrameCapture
      readDesktopCommentCamera={readDesktopCommentCamera}
      readCommentPlayback={() => {
        const { playback, camera } = store.getState();
        return mobile && camera.cameraMode === "trajectory"
          ? { playback, playbackEpoch: getTouchScrollEpoch() }
          : { playback };
      }}
      readCommentElapsed={() => {
        const { camera, playback } = store.getState();
        return getTimelineTrackPresence(frameTrajectory ?? undefined)
          .hasTracks &&
          (!playback.playing ||
            (mobile && camera.cameraMode === "trajectory")) &&
          !heldDisplay &&
          !heldBridge
          ? playback.elapsed
          : undefined;
      }}
      retainComparisonPlacementPhoto={() =>
        store.getState().camera.cameraMode === "trajectory"
      }
      webGlFxaa
      canonicalVisibilityMayAffectCapture={canonicalVisibilityMayAffectCapture}
      timeline={
        timelineEnabled
          ? {
              owner: timelineOwner,
              source: visibilitySource,
              retainPresentedVisibility: !!heldDisplay,
              canSubmit: (visibility) => {
                const live = store.getState();
                if (holding) return live.sceneApplyHandoff?.held === presented;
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
      isCameraSourceCurrent={() => {
        // The trajectory above already is the exact camera source selected by
        // SceneContents for this draw, including its deliberate After gaps.
        const live = store.getState();
        const preview = live.pendingScenePreview;
        if (
          !frameTrajectory ||
          handoff ||
          live.sceneReview ||
          live.sceneApplyHandoff ||
          live.heldCommentAfter ||
          frameCapture.readPixelRequest() ||
          preview?.presentation !== pending?.presentation ||
          preview?.before !== pending?.before ||
          preview?.etag !== pending?.etag ||
          preview?.pairedCommentCamera !== pending?.pairedCommentCamera ||
          (pending && !pending.before && !evidenceCurrent())
        )
          return false;
        const projected =
          after?.trajectory ??
          (exactNormalAfter ? pending?.pairedCommentCamera : undefined);
        if (projected) return frameTrajectory === projected;

        // The saved camera can change in the cache while the committed scene
        // and R3F callbacks still hold its predecessor.
        const saved = client.getQueryState<GetCompiledTrajectoryQueryResult>(
          getGetCompiledTrajectoryQueryKey(projectId),
        );
        return (
          saved?.status === "success" &&
          saved.data?.status === 200 &&
          saved.data.data === frameTrajectory
        );
      }}
      // Stamp the sampled graph as read-only, even if the bridge ends
      // between frame admission and the completed native draw.
      readOnlyReview={!!review || !!heldBridge}
      captureOnly={!!capture}
      readCommentScope={(selection) =>
        canEdit ? readCommentFrameScope(store, projectId, selection) : undefined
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
          recordSceneReviewFrame(stamp, ready, trajectory, rendererCurrent);
        }
      }}
    />
  );
}
