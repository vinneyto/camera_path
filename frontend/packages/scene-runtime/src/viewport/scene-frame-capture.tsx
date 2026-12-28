"use client";

import {
  observeWebGpuDeviceLoss,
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
import type { ScenePresentation } from "@camera-path/store/editor-store";
import type {
  CommentFrameScope,
  ReadOrdinaryCommentScope,
  ScenePixelRequest,
} from "./viewport-frame-capture";

type ReadyPixels = Readonly<{
  request: ScenePixelRequest;
  presentation: ScenePresentation;
}>;

export function SceneFrameCapture({
  after,
  backgroundOverride,
  fallbackBackground,
  vignette,
  trajectory = null,
  readOnlyReview = false,
  captureOnly = false,
  pixelsReadyFor,
  canCopyPixels,
  readCommentScope,
  readOrdinaryCommentScope,
  canRetainOrdinaryPhoto,
  observeOrdinaryPhotoSurface,
  canSubmitSuccessor,
  onReviewFrame,
  readyHandoff,
  onHandoffFrame,
}: {
  after?: ScenePresentation;
  backgroundOverride?: string;
  fallbackBackground?: string;
  vignette?: ViewportVignette;
  trajectory?: NonNullable<ScenePresentation["trajectory"]> | null;
  readOnlyReview?: boolean;
  captureOnly?: boolean;
  pixelsReadyFor?: ReadyPixels;
  canCopyPixels?: (
    ready: ReadyPixels,
    trajectory: NonNullable<ScenePresentation["trajectory"]> | null,
  ) => boolean;
  readCommentScope?: (selection?: object) => CommentFrameScope | undefined;
  readOrdinaryCommentScope?: ReadOrdinaryCommentScope;
  canRetainOrdinaryPhoto?: () => boolean;
  observeOrdinaryPhotoSurface?: (listener: () => void) => () => void;
  /** Present only while this committed successor still owns the handoff. */
  canSubmitSuccessor?: () => boolean;
  onReviewFrame?: (
    after: ScenePresentation,
    trajectory: NonNullable<ScenePresentation["trajectory"]> | null,
    rendererCurrent: () => boolean,
  ) => void;
  readyHandoff?: ScenePresentation;
  onHandoffFrame?: (successor: ScenePresentation, displayed: boolean) => void;
} = {}) {
  const { frameCapture } = useViewportServices();
  const get = useThree((state) => state.get);
  const gl = useThree((state) => state.gl);
  const pipeline = useOptionalRenderPipeline();
  const registerAfterRender = pipeline?.registerAfterRender;
  const registerFrameGuard = pipeline?.registerFrameGuard;
  const webGpuRenderer = pipeline?.renderer;
  const readyRequest = pixelsReadyFor?.request;
  const readyPresentation = pixelsReadyFor?.presentation;
  const captureOrdinary = readOrdinaryCommentScope !== undefined;
  const rendererUsable = useRef<() => boolean>(undefined);
  const releaseOrdinaryPhoto = useRef<() => void>(undefined);
  const frame = useRef<{
    after?: ScenePresentation;
    backgroundOverride?: string;
    fallbackBackground?: string;
    vignette?: ViewportVignette;
    trajectory: typeof trajectory;
    readOnlyReview: boolean;
    captureOnly: boolean;
    pixelsReadyFor?: ReadyPixels;
    readyHandoff?: ScenePresentation;
  }>(undefined);
  const reportReviewFrame = useEffectEvent(
    (
      stamp: ScenePresentation,
      drawnTrajectory: typeof trajectory,
      rendererCurrent: () => boolean,
    ) => onReviewFrame?.(stamp, drawnTrajectory, rendererCurrent),
  );
  const canCopy = useEffectEvent(
    (ready: ReadyPixels, drawnTrajectory: typeof trajectory) =>
      canCopyPixels?.(ready, drawnTrajectory) ?? true,
  );
  const readComment = useEffectEvent((selection?: object) =>
    readCommentScope?.(selection),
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
  const checkPipelineSubmission = useEffectEvent(() => {
    if (!canSubmitSuccessor) return true;
    if (rendererUsable.current?.() && canSubmitSuccessor()) return true;
    frame.current = undefined;
    return false;
  });
  // Take over Fiber's automatic WebGL draw only for a provisional successor.
  // All other WebGL frames retain the ordinary Fiber loop.
  const submitWebGl = !!canSubmitSuccessor && !pipeline;
  useFrame(
    (state) => {
      if (
        submitWebGl &&
        (!rendererUsable.current?.() || !canSubmitSuccessor?.())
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
        readOnlyReview,
        captureOnly,
        pixelsReadyFor,
        readyHandoff,
      };
      if (submitWebGl) state.gl.render(state.scene, state.camera);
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
    );
    releaseOrdinaryPhoto.current = releasePhoto;
    const stopWatchingSurface = observeOrdinaryPhotoSurface?.(() => {
      if (!canRetainPhoto()) releasePhoto();
    });
    const stopWatchingSession =
      frameCapture.observeRendererSession(releasePhoto);
    const resize = captureOrdinary
      ? new ResizeObserver(() => {
          if (displayedView && !matchesSize(displayedView)) releasePhoto();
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
    const loseContext = () => frameCapture.fail(lossError);
    const restoreContext = () => frameCapture.restore();
    const stopObserving = webGpuRenderer
      ? observeWebGpuDeviceLoss(webGpuRenderer, () =>
          frameCapture.fail("The WebGPU device was lost."),
        )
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
      if (frameCapture.error) return;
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
      if (!presented.readOnlyReview) frameCapture.recordView(view);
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
      if (view && presented.after)
        reportReviewFrame(
          presented.after,
          presented.trajectory,
          rendererCurrent,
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
    const unregister = registerAfterRender
      ? registerAfterRender(capture)
      : addAfterEffect(capture);
    const unregisterGuard = registerFrameGuard?.(() =>
      checkPipelineSubmission(),
    );
    return () => {
      frame.current = undefined;
      vignetteLayer.dispose();
      if (presentedBackground !== undefined)
        canvas.style.backgroundColor = previousBackground;
      rendererUsable.current = undefined;
      releaseOrdinaryPhoto.current = undefined;
      resize?.disconnect();
      stopWatchingSurface?.();
      stopWatchingSession();
      releasePhoto();
      stopObserving?.();
      canvas.removeEventListener("webglcontextlost", loseContext);
      canvas.removeEventListener("webglcontextrestored", restoreContext);
      unregister();
      unregisterGuard?.();
      disconnect();
    };
  }, [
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
