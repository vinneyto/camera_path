"use client";

import {
  observeWebGpuDeviceLoss,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import type { CommentSceneView } from "@camera-path/types/api";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { copySceneFrame } from "./copy-scene-frame";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { useViewportServices } from "./viewport-provider";
import type { ScenePresentation } from "@camera-path/store/editor-store";

export function SceneFrameCapture({
  after,
  trajectory = null,
  readOnlyReview = false,
  pixelsReadyFor,
  canCopyPixels,
  onReviewFrame,
  readyHandoff,
  onHandoffFrame,
}: {
  after?: ScenePresentation;
  trajectory?: NonNullable<ScenePresentation["trajectory"]> | null;
  readOnlyReview?: boolean;
  pixelsReadyFor?: object;
  canCopyPixels?: (request: object) => boolean;
  onReviewFrame?: (
    after: ScenePresentation,
    trajectory: NonNullable<ScenePresentation["trajectory"]> | null,
  ) => void;
  readyHandoff?: ScenePresentation;
  onHandoffFrame?: (successor: ScenePresentation, displayed: boolean) => void;
} = {}) {
  const { frameCapture } = useViewportServices();
  const get = useThree((state) => state.get);
  const gl = useThree((state) => state.gl);
  const pipeline = useOptionalRenderPipeline();
  const registerAfterRender = pipeline?.registerAfterRender;
  const webGpuRenderer = pipeline?.renderer;
  const frame = useRef<{
    after?: ScenePresentation;
    trajectory: typeof trajectory;
    readOnlyReview: boolean;
    pixelsReadyFor?: object;
    readyHandoff?: ScenePresentation;
  }>(undefined);
  const reportReviewFrame = useEffectEvent(
    (stamp: ScenePresentation, drawnTrajectory: typeof trajectory) =>
      onReviewFrame?.(stamp, drawnTrajectory),
  );
  const canCopy = useEffectEvent(
    (request: object) => canCopyPixels?.(request) ?? true,
  );
  const reportHandoffFrame = useEffectEvent(
    (stamp: ScenePresentation, displayed: boolean) =>
      onHandoffFrame?.(stamp, displayed),
  );
  useFrame(() => {
    // Sample the committed render inputs, not merely the latest request or
    // a readiness report that might have arrived after this frame began.
    frame.current = {
      after,
      trajectory,
      readOnlyReview,
      pixelsReadyFor,
      readyHandoff,
    };
  });
  useLayoutEffect(() => {
    if (pixelsReadyFor || readyHandoff) get().invalidate();
  }, [after, get, pixelsReadyFor, readyHandoff]);
  useLayoutEffect(() => {
    const canvas = gl.domElement;
    const lossError = "The scene graphics context was lost.";
    const disconnect = frameCapture.connect(
      () => get().invalidate(),
      () => {
        if (get().gl !== gl) return "The scene renderer changed.";
        if (!webGpuRenderer && gl.getContext().isContextLost())
          return lossError;
      },
    );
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
      if (!presented) return;
      const current = get();
      if (current.gl !== gl) return;
      frameCapture.checkRenderer();
      if (frameCapture.error) return;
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
      if (view && presented.after)
        reportReviewFrame(presented.after, presented.trajectory);
      if (view && presented.readyHandoff)
        reportHandoffFrame(
          presented.readyHandoff,
          presented.after === presented.readyHandoff,
        );
      if (
        presented.after ||
        presented.readOnlyReview ||
        !presented.pixelsReadyFor ||
        presented.pixelsReadyFor !== frameCapture.readPixelRequest() ||
        !canCopy(presented.pixelsReadyFor)
      )
        return;
      frameCapture.accept(() => {
        if (!view) throw new Error("The presented scene frame is not usable.");
        return copySceneFrame(canvas, view);
      });
    }
    const unregister = registerAfterRender
      ? registerAfterRender(capture)
      : addAfterEffect(capture);
    return () => {
      frame.current = undefined;
      stopObserving?.();
      canvas.removeEventListener("webglcontextlost", loseContext);
      canvas.removeEventListener("webglcontextrestored", restoreContext);
      unregister();
      disconnect();
    };
  }, [frameCapture, get, gl, registerAfterRender, webGpuRenderer]);
  return null;
}
