"use client";
import { WebGLRenderer } from "three";

import {
  createWebGlFxaa,
  observeWebGpuDeviceLoss,
  readViewportPickPresentation,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import type {
  CommentSceneView,
  ViewportVignette,
} from "@camera-path/types/api";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { copySceneFrame } from "./copy-scene-frame";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { useViewportServices } from "./viewport-provider";
import { ViewportVignetteLayer } from "./viewport-vignette-layer";
import type {
  ViewportTimelineFrame,
  ViewportTimelineSource,
} from "./viewport-timeline-frame";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import type {
  CommentFramePlayback,
  CommentFrameScope,
  PresentedDesktopCamera,
  ReadOrdinaryCommentScope,
  ScenePixelRequest,
} from "./viewport-frame-capture";

type ReadyPixels = Readonly<{
  request: ScenePixelRequest;
  presentation: ScenePresentation;
}>;
type EffectiveVisibility = ReadonlyMap<string, boolean>;

export function SceneFrameCapture({
  after,
  backgroundOverride,
  fallbackBackground,
  vignette,
  trajectory = null,
  isCameraSourceCurrent,
  readOnlyReview = false,
  captureOnly = false,
  pixelsReadyFor,
  canCopyPixels,
  canCopyAdmittedComparison,
  readCommentScope,
  readCommentElapsed,
  readCommentPlayback,
  readDesktopCommentCamera,
  retainComparisonPlacementPhoto,
  readOrdinaryCommentScope,
  canRetainOrdinaryPhoto,
  observeOrdinaryPhotoSurface,
  canSubmitSuccessor,
  onReviewFrame,
  onReducedFrame,
  readyHandoff,
  onHandoffFrame,
  canonicalVisibilityMayAffectCapture = false,
  webGlFxaa = false,
  timeline,
}: {
  after?: ScenePresentation;
  backgroundOverride?: string;
  fallbackBackground?: string;
  vignette?: ViewportVignette;
  trajectory?: NonNullable<ScenePresentation["trajectory"]> | null;
  isCameraSourceCurrent?: () => boolean;
  readOnlyReview?: boolean;
  captureOnly?: boolean;
  pixelsReadyFor?: ReadyPixels;
  canCopyPixels?: (
    ready: ReadyPixels,
    trajectory: NonNullable<ScenePresentation["trajectory"]> | null,
  ) => boolean;
  canCopyAdmittedComparison?: (
    presentation?: ScenePresentation,
    visibility?: EffectiveVisibility,
  ) => boolean;
  readCommentScope?: (selection?: object) => CommentFrameScope | undefined;
  readCommentElapsed?: () => number | undefined;
  readCommentPlayback?: () => CommentFramePlayback;
  readDesktopCommentCamera?: () => PresentedDesktopCamera | undefined;
  /** Retain the exact comparison for timed placement without native tracks. */
  retainComparisonPlacementPhoto?: () => boolean;
  readOrdinaryCommentScope?: ReadOrdinaryCommentScope;
  canRetainOrdinaryPhoto?: () => boolean;
  observeOrdinaryPhotoSurface?: (listener: () => void) => () => void;
  /** Present only while this committed successor still owns the handoff. */
  canSubmitSuccessor?: (visibility?: EffectiveVisibility) => boolean;
  onReviewFrame?: (
    after: ScenePresentation,
    trajectory: NonNullable<ScenePresentation["trajectory"]> | null,
    rendererCurrent: () => boolean,
    visibility?: EffectiveVisibility,
    source?: ViewportTimelineSource,
  ) => void;
  onReducedFrame?: (after: ScenePresentation) => void;
  readyHandoff?: ScenePresentation;
  onHandoffFrame?: (successor: ScenePresentation, displayed: boolean) => void;
  canonicalVisibilityMayAffectCapture?: boolean;
  webGlFxaa?: boolean;
  timeline?: {
    owner: ViewportTimelineFrame;
    source: ViewportTimelineSource | undefined;
    retainPresentedVisibility?: boolean;
    canSubmit: (visibility?: EffectiveVisibility) => boolean;
    capturePickAuthority?: () => () => boolean;
    readElapsedSeconds: () => number;
    report: (message?: string) => void;
  };
} = {}) {
  const { frameCapture } = useViewportServices();
  const get = useThree((state) => state.get);
  const gl = useThree((state) => state.gl);
  const pipeline = useOptionalRenderPipeline();
  const registerAfterRender = pipeline?.registerAfterRender;
  const registerFrameGuard = pipeline?.registerFrameGuard;
  const registerFrameRenderer = pipeline?.registerFrameRenderer;
  const timelineOwner = timeline?.owner;
  const webGpuRenderer = pipeline?.renderer;
  const readyRequest = pixelsReadyFor?.request;
  const readyPresentation = pixelsReadyFor?.presentation;
  const captureOrdinary = readOrdinaryCommentScope !== undefined;
  const captureComparison = canCopyAdmittedComparison !== undefined;
  const rendererUsable = useRef<() => boolean>(undefined);
  const submitTimelineFrame = useRef<(draw: () => void) => boolean>(undefined);
  const finishWebGl = useRef<() => void>(undefined);
  const fxaa = useRef<ReturnType<typeof createWebGlFxaa>>(undefined);
  useLayoutEffect(() => {
    if (!webGlFxaa || pipeline || !(gl instanceof WebGLRenderer)) return;
    const pass = createWebGlFxaa(gl);
    fxaa.current = pass;
    return () => {
      fxaa.current = undefined;
      pass.dispose();
    };
  }, [gl, pipeline, webGlFxaa]);
  const releaseOrdinaryPhoto = useRef<() => void>(undefined);
  const frame = useRef<{
    after?: ScenePresentation;
    backgroundOverride?: string;
    fallbackBackground?: string;
    vignette?: ViewportVignette;
    trajectory: typeof trajectory;
    isCameraSourceCurrent?: () => boolean;
    readOnlyReview: boolean;
    captureOnly: boolean;
    reduced?: boolean;
    visibility?: EffectiveVisibility;
    timelineSource?: ViewportTimelineSource;
    commentElapsed?: number;
    commentPlayback?: CommentFramePlayback;
    desktopCamera?: PresentedDesktopCamera;
    pixelsReadyFor?: ReadyPixels;
    readyHandoff?: ScenePresentation;
  }>(undefined);
  const reportReviewFrame = useEffectEvent(
    (
      stamp: ScenePresentation,
      drawnTrajectory: typeof trajectory,
      rendererCurrent: () => boolean,
      visibility?: EffectiveVisibility,
      source?: ViewportTimelineSource,
    ) =>
      onReviewFrame?.(
        stamp,
        drawnTrajectory,
        rendererCurrent,
        visibility,
        source,
      ),
  );
  const reportReducedFrame = useEffectEvent((stamp: ScenePresentation) =>
    onReducedFrame?.(stamp),
  );
  const canCopy = useEffectEvent(
    (ready: ReadyPixels, drawnTrajectory: typeof trajectory) =>
      canCopyPixels?.(ready, drawnTrajectory) ?? true,
  );
  const readComment = useEffectEvent((selection?: object) =>
    readCommentScope?.(selection),
  );
  const matchesLiveComparison = useEffectEvent(
    (presentation?: ScenePresentation, visibility?: EffectiveVisibility) =>
      canCopyAdmittedComparison?.(presentation, visibility) === true,
  );
  const canRetainPlacementPhoto = useEffectEvent(
    () => retainComparisonPlacementPhoto?.() === true,
  );
  const readOrdinaryComment = useEffectEvent((selection?: object) =>
    readOrdinaryCommentScope?.(selection),
  );
  const canRetainPhoto = useEffectEvent(
    () => canRetainOrdinaryPhoto?.() === true,
  );
  const reportHandoffFrame = useEffectEvent(
    (stamp: ScenePresentation, displayed: boolean) =>
      onHandoffFrame?.(stamp, displayed),
  );
  const successorMayDraw = useEffectEvent(
    (visibility?: EffectiveVisibility) =>
      !canSubmitSuccessor ||
      (!!rendererUsable.current?.() && canSubmitSuccessor(visibility)),
  );
  const readTimeline = useEffectEvent(() => timeline);
  const requiresTimelineCaptureGuard = useEffectEvent(
    () =>
      canonicalVisibilityMayAffectCapture ||
      !!timeline?.source ||
      timeline?.owner.needsAuthoredRestoration() === true,
  );
  const retireTimeline = useEffectEvent(() => timelineOwner?.reset());
  const renderTimeline = useEffectEvent((draw: () => void) => {
    if (!timeline) return false;
    const state = get();
    const presented = frame.current;
    const request = frameCapture.readPixelRequest();
    const elapsedSeconds = timeline.retainPresentedVisibility
      ? "last-presented"
      : timeline.readElapsedSeconds();
    let visibility: EffectiveVisibility | undefined;
    const admitted = timeline.owner.submit({
      source: timeline.source,
      elapsedSeconds,
      camera: state.camera,
      capture: !!request,
      canPick: timeline.capturePickAuthority?.(),
      allowReduced: !canSubmitSuccessor,
      requestFrame: state.invalidate,
      canDraw: (sample) => {
        visibility = sample;
        return (
          !!rendererUsable.current?.() &&
          readTimeline()?.owner === timeline.owner &&
          readTimeline()?.source === timeline.source &&
          (!timeline.source || timeline.canSubmit(sample)) &&
          frameCapture.readPixelRequest() === request &&
          state.gl.getRenderTarget() === null &&
          successorMayDraw(sample)
        );
      },
      draw,
      report: timeline.report,
    });
    if (presented && frame.current === presented) {
      if (admitted === false) frame.current = undefined;
      else {
        presented.reduced = admitted === "reduced";
        presented.visibility = visibility;
        if (presented.commentElapsed !== undefined)
          presented.commentElapsed =
            elapsedSeconds === "last-presented" ? undefined : elapsedSeconds;
      }
    }
    return admitted !== false;
  });
  useLayoutEffect(() => {
    if (!timelineOwner) return;
    const disconnect = timelineOwner.connect();
    const submit = (draw: () => void) => renderTimeline(draw);
    submitTimelineFrame.current = submit;
    const unregister = registerFrameRenderer?.(submit);
    return () => {
      submitTimelineFrame.current = undefined;
      unregister?.();
      disconnect();
    };
  }, [registerFrameRenderer, timelineOwner]);
  // Ordinary WebGL still uses Fiber's automatic draw. The timeline and
  // provisional successor paths need ownership before the framebuffer clears.
  const submitWebGl =
    !!(
      canSubmitSuccessor ||
      webGlFxaa ||
      timelineOwner ||
      canonicalVisibilityMayAffectCapture
    ) && !pipeline;
  useFrame(
    (state) => {
      if (
        submitWebGl &&
        (frameCapture.rejectUnsafeTimelineRequest() ||
          !rendererUsable.current?.() ||
          (!timelineOwner && canSubmitSuccessor && !canSubmitSuccessor()))
      ) {
        frame.current = undefined;
        return;
      }
      // Sample the committed render inputs, not merely the latest request or
      // a readiness report that might have arrived after this frame began.
      frame.current = {
        after,
        backgroundOverride,
        fallbackBackground,
        vignette,
        trajectory,
        isCameraSourceCurrent,
        readOnlyReview,
        captureOnly,
        timelineSource: timeline?.source,
        commentElapsed: readCommentElapsed?.(),
        commentPlayback: readCommentPlayback?.(),
        desktopCamera: readDesktopCommentCamera?.(),
        pixelsReadyFor,
        readyHandoff,
      };
      if (submitWebGl) {
        const draw = () => {
          state.gl.render(state.scene, state.camera);
          fxaa.current?.apply();
        };
        if (timelineOwner) {
          if (!submitTimelineFrame.current?.(draw)) frame.current = undefined;
          else finishWebGl.current?.();
        } else draw();
      }
    },
    submitWebGl ? 1 : 0,
  );
  useLayoutEffect(() => {
    if (readyRequest || readyHandoff) get().invalidate();
  }, [
    after,
    canSubmitSuccessor,
    get,
    readyRequest,
    readyPresentation,
    readyHandoff,
  ]);
  useLayoutEffect(() => {
    const canvas = gl.domElement;
    const vignetteLayer = new ViewportVignetteLayer(canvas);
    // The WebGPU swap texture expires at presentation. Retain its actual
    // composited pixels before expiry, reusing one bounded backing canvas.
    // The native editor WebGL context retains its buffer until the next draw.
    const needsRetainedPixels =
      captureOrdinary &&
      (webGpuRenderer ||
        !gl.getContext().getContextAttributes()?.preserveDrawingBuffer);
    let retained: HTMLCanvasElement | undefined;
    let displayedView: CommentSceneView | undefined;
    let admittedView: CommentSceneView | undefined;
    let admittedPixels: HTMLCanvasElement | undefined;
    function releasePhoto() {
      if (frameCapture.ownsRenderer(disconnect)) frameCapture.recordDisplayed();
      displayedView = undefined;
      if (!retained) return;
      retained.width = retained.height = 0;
      retained = undefined;
    }
    function matchesSize(view: CommentSceneView) {
      const { width, height } = canvas.getBoundingClientRect();
      return (
        canvas.isConnected &&
        canvas.width === view.raster_width &&
        canvas.height === view.raster_height &&
        width === view.css_width &&
        height === view.css_height
      );
    }
    const previousBackground = canvas.style.backgroundColor;
    function releaseAdmitted() {
      admittedView = undefined;
      if (frameCapture.ownsRenderer(disconnect))
        frameCapture.recordAdmittedCopy();
    }
    let presentedBackground: string | undefined;
    const lossError = "The scene graphics context was lost.";
    const disconnect = frameCapture.connect(
      () => get().invalidate(),
      () => {
        if (get().gl !== gl) return "The scene renderer changed.";
        if (!webGpuRenderer && gl.getContext().isContextLost())
          return lossError;
      },
      (selection) => readComment(selection),
      captureOrdinary
        ? (selection) => readOrdinaryComment(selection)
        : undefined,
      () => requiresTimelineCaptureGuard(),
      canvas,
      () => {
        const { camera, scene } = get();
        const pick = readViewportPickPresentation(scene);
        if (pick?.isCurrent() === false) return;
        try {
          return readSceneFrameMetadata(canvas, pick?.camera ?? camera);
        } catch {
          // A resize or unsupported lens can retire the ray before another draw.
        }
      },
      // The scene badges use Drei Html without a custom portal. Both Canvas
      // adapters use Fiber's connected DOM event target as their portal host.
      () => get().events.connected ?? canvas.parentElement,
    );
    releaseOrdinaryPhoto.current = releasePhoto;
    const stopWatchingSurface = observeOrdinaryPhotoSurface?.(() => {
      if (!canRetainPhoto()) releasePhoto();
    });
    const stopWatchingSession = frameCapture.observeRendererSession(() => {
      releasePhoto();
      releaseAdmitted();
    });
    const resize =
      captureOrdinary || captureComparison
        ? new ResizeObserver(() => {
            if (displayedView && !matchesSize(displayedView)) releasePhoto();
            if (admittedView && !matchesSize(admittedView)) releaseAdmitted();
          })
        : undefined;
    resize?.observe(canvas);
    const rendererCurrent = () => {
      if (!frameCapture.ownsRenderer(disconnect) || get().gl !== gl)
        return false;
      frameCapture.checkRenderer();
      return !frameCapture.error;
    };
    rendererUsable.current = rendererCurrent;
    const loseContext = () => {
      retireTimeline();
      frameCapture.fail(lossError);
    };
    const restoreContext = () => frameCapture.restore();
    const stopObserving = webGpuRenderer
      ? observeWebGpuDeviceLoss(webGpuRenderer, () => {
          retireTimeline();
          frameCapture.fail("The WebGPU device was lost.");
        })
      : undefined;
    if (!webGpuRenderer) {
      canvas.addEventListener("webglcontextlost", loseContext);
      canvas.addEventListener("webglcontextrestored", restoreContext);
    }
    function capture() {
      const presented = frame.current;
      frame.current = undefined;
      // The global WebGL callback also runs for other Fiber roots.
      if (!presented || !frameCapture.ownsRenderer(disconnect)) return;
      const current = get();
      if (current.gl !== gl) return;
      frameCapture.checkRenderer();
      if (frameCapture.error || !successorMayDraw(presented.visibility)) return;
      const { backgroundOverride, fallbackBackground, vignette } = presented;
      if (presentedBackground !== backgroundOverride) {
        presentedBackground = backgroundOverride;
        canvas.style.backgroundColor = backgroundOverride ?? previousBackground;
      }
      const mask = vignetteLayer.show(vignette);
      let view: CommentSceneView | undefined;
      try {
        const source = readSceneFrameMetadata(canvas, current.camera);
        if (isUsableSceneView(source)) view = source;
      } catch {
        // A renderer can present before its viewport/lens is usable.
      }
      // The default preview uses the live camera. Pose/frame observers do
      // not need canonical pixels, while a historical review is isolated.
      if (!presented.readOnlyReview && !presented.reduced) {
        const { trajectory, isCameraSourceCurrent } = presented;
        frameCapture.recordView(
          view,
          presented.commentElapsed,
          !presented.captureOnly && trajectory && isCameraSourceCurrent
            ? { trajectory, isCurrent: isCameraSourceCurrent }
            : undefined,
          // A capture-only draw does not own the active-Play touch handoff.
          presented.captureOnly
            ? { playback: presented.commentPlayback?.playback }
            : presented.commentPlayback,
          presented.captureOnly ? undefined : presented.desktopCamera,
        );
      } else frameCapture.clearCameraSource();
      if (presented.reduced) releaseAdmitted();
      if (
        !presented.reduced &&
        (presented.timelineSource ||
          (presented.commentElapsed !== undefined &&
            canRetainPlacementPhoto())) &&
        matchesLiveComparison(presented.after, presented.visibility)
      ) {
        releaseAdmitted();
        const stamp = frameCapture.readFrame();
        const pick = readViewportPickPresentation(current.scene);
        if (
          view &&
          stamp &&
          (presented.timelineSource ? pick?.isCurrent() : !pick) &&
          (webGpuRenderer ||
            gl.getContext().getContextAttributes()?.preserveDrawingBuffer) &&
          !presented.readOnlyReview &&
          !presented.captureOnly
        ) {
          const shown = view;
          if (webGpuRenderer) {
            admittedPixels ??= canvas.ownerDocument.createElement("canvas");
            // The compositor's current swap texture is only readable here.
            try {
              copySceneFrame(
                canvas,
                shown,
                {},
                { destination: admittedPixels, markerSource: false },
              );
            } catch {
              admittedPixels.width = admittedPixels.height = 0;
              admittedPixels = undefined;
            }
          }
          const comparisonPixels = webGpuRenderer ? admittedPixels : canvas;
          if (comparisonPixels) {
            admittedView = shown;
            frameCapture.recordAdmittedCopy(
              stamp,
              () => {
                if (
                  !rendererCurrent() ||
                  !matchesSize(shown) ||
                  readViewportPickPresentation(current.scene) !== pick ||
                  pick?.isCurrent() === false
                )
                  throw new Error(
                    "The admitted scene frame is no longer readable.",
                  );
                return copySceneFrame(
                  comparisonPixels,
                  shown,
                  {
                    backdrop:
                      backgroundOverride ??
                      (mask ? fallbackBackground : undefined),
                    mask,
                  },
                  { markerSource: canvas },
                );
              },
              (side) =>
                side === presented.after &&
                readTimeline()?.source === presented.timelineSource &&
                matchesLiveComparison(side, presented.visibility),
            );
          }
        }
      }
      if (captureOrdinary) {
        if (
          view &&
          !presented.readOnlyReview &&
          !presented.captureOnly &&
          canRetainPhoto()
        ) {
          const shown = view;
          const backdrop = canvas.style.backgroundColor || fallbackBackground;
          try {
            if (needsRetainedPixels)
              retained ??= canvas.ownerDocument.createElement("canvas");
            if (retained)
              copySceneFrame(
                canvas,
                shown,
                {},
                { destination: retained, markerSource: false },
              );
            displayedView = shown;
            frameCapture.recordDisplayed(() => {
              if (!canRetainPhoto() || !matchesSize(shown)) {
                releasePhoto();
                throw new Error(
                  "The scene viewport changed. Try Screenshot again.",
                );
              }
              return copySceneFrame(
                retained ?? canvas,
                shown,
                { backdrop, mask },
                { markerSource: canvas },
              );
            });
          } catch {
            // A failed copy cannot publish the last frame under the new pose.
            releasePhoto();
          }
        } else releasePhoto();
      }
      if (presented.reduced) {
        // The fallback pixels are readable as an ordinary photo, but are not
        // a completed viewport sample or proof of a comparison or handoff.
        if (presented.after) reportReducedFrame(presented.after);
        return;
      }
      if (view && presented.after)
        reportReviewFrame(
          presented.after,
          presented.trajectory,
          rendererCurrent,
          presented.visibility,
          presented.timelineSource,
        );
      if (view && presented.readyHandoff)
        reportHandoffFrame(
          presented.readyHandoff,
          presented.after === presented.readyHandoff,
        );
      const request = frameCapture.readPixelRequest();
      const candidate = presented.pixelsReadyFor;
      if (
        presented.readOnlyReview ||
        !request ||
        candidate?.request !== request ||
        presented.after !== request.comment?.presentation ||
        !canCopy(candidate, presented.trajectory)
      )
        return;
      frameCapture.accept(() => {
        if (!view) throw new Error("The presented scene frame is not usable.");
        return copySceneFrame(canvas, view, {
          backdrop:
            backgroundOverride ?? (mask ? fallbackBackground : undefined),
          mask,
        });
      });
    }
    // The owned WebGL submission captures synchronously and clears the slot;
    // the automatic source-off draw still finishes through Fiber's callback.
    finishWebGl.current = capture;
    const unregister = registerAfterRender
      ? registerAfterRender(capture)
      : addAfterEffect(capture);
    const unregisterGuard = registerFrameGuard?.(() => {
      if (
        !frameCapture.rejectUnsafeTimelineRequest() &&
        (readTimeline() || successorMayDraw())
      )
        return true;
      frame.current = undefined;
      return false;
    });
    return () => {
      frame.current = undefined;
      vignetteLayer.dispose();
      if (presentedBackground !== undefined)
        canvas.style.backgroundColor = previousBackground;
      rendererUsable.current = undefined;
      finishWebGl.current = undefined;
      releaseOrdinaryPhoto.current = undefined;
      resize?.disconnect();
      if (admittedPixels) admittedPixels.width = admittedPixels.height = 0;
      stopWatchingSurface?.();
      stopWatchingSession();
      releasePhoto();
      stopObserving?.();
      canvas.removeEventListener("webglcontextlost", loseContext);
      canvas.removeEventListener("webglcontextrestored", restoreContext);
      unregister?.();
      unregisterGuard?.();
      disconnect();
    };
  }, [
    captureComparison,
    captureOrdinary,
    frameCapture,
    get,
    gl,
    observeOrdinaryPhotoSurface,
    registerAfterRender,
    registerFrameGuard,
    webGpuRenderer,
  ]);
  // Auth and input-layout changes need not coincide with a draw or a store event.
  useLayoutEffect(() => {
    if (!canRetainPhoto()) releaseOrdinaryPhoto.current?.();
  });
  return null;
}
